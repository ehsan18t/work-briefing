// 1-minute notification scheduler: meeting alerts (always fire, even outside work hours),
// custom timed reminders (always fire), and morning / midday / end-of-day digests.

import { type CalendarPayload, verifyCalendarEventLive } from "./calendar_sync.ts";
import { getContext } from "./context.ts";
import { type Db, str } from "./db.ts";
import { parseIso } from "./ranking.ts";
import { formatLocalTime, localParts, reminderView } from "./reminders.ts";
import type { Settings } from "./settings.ts";
import { brief, loadSettings } from "./tasks.ts";
import { escHtml, formatTodayBriefHtml, type InlineButton, sendTelegram } from "./telegram.ts";
import { control, now, toUser, type User, workspace } from "./users.ts";

const MARKER_EVENTS = new Set(["workingLocation", "birthday", "outOfOffice", "focusTime"]);

export function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** True when local HH:MM falls inside [quietStart, quietEnd) (supports overnight windows like 22:30 -> 08:00). */
export function inQuietHours(hhmm: string, quietStart: string, quietEnd: string): boolean {
  if (!quietStart || !quietEnd || quietStart === quietEnd) return false;
  const cur = hhmmToMinutes(hhmm);
  const start = hhmmToMinutes(quietStart);
  const end = hhmmToMinutes(quietEnd);
  if (start < end) return cur >= start && cur < end;
  return cur >= start || cur < end;
}

/** True when current local time is at or 1 minute past target HH:MM (resilient to minor cron jitter). */
function atScheduledTime(curHhmm: string, targetHhmm: string): boolean {
  const diff = hhmmToMinutes(curHhmm) - hhmmToMinutes(targetHhmm);
  return diff === 0 || diff === 1;
}

async function claimDedup(ws: Db, key: string): Promise<boolean> {
  const res = await ws.all(
    "INSERT OR IGNORE INTO notification_log (dedup_key, sent_at) VALUES (?, ?) RETURNING dedup_key",
    [key, now()],
  );
  return res.length > 0;
}

async function processDueReminders(ws: Db, env: Env, chatId: string, tz: string, nowIso: string): Promise<void> {
  const due = await ws.all(
    `SELECT * FROM reminders
     WHERE done_at IS NULL AND sent_at IS NULL AND remind_at <= ?
     ORDER BY remind_at ASC LIMIT 20`,
    [nowIso],
  );
  for (const row of due) {
    const r = reminderView(row);
    // Mark sent first so a retry never double-notifies.
    const claimed = await ws.all(
      "UPDATE reminders SET sent_at = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL RETURNING id",
      [nowIso, nowIso, r.id],
    );
    if (!claimed.length) continue;

    const lines = [`<b>Reminder</b>: ${escHtml(r.title)}`];
    if (r.notes) lines.push(escHtml(r.notes));
    const meta = [
      formatLocalTime(r.remind_at, tz),
      r.repeat_rule ? `repeats ${r.repeat_rule}` : "",
      r.task_id ? `linked ${r.task_id}` : "",
      r.id,
    ]
      .filter(Boolean)
      .join(" · ");
    lines.push(`<i>${escHtml(meta)}</i>`);

    const buttons: InlineButton[][] = [
      [
        { text: "Done", callback_data: `rem:done:${r.id}` },
        { text: "+15m", callback_data: `rem:snooze:${r.id}:15` },
        { text: "+1h", callback_data: `rem:snooze:${r.id}:60` },
        { text: "Tomorrow 9am", callback_data: `rem:tomorrow:${r.id}` },
      ],
    ];
    await sendTelegram(env, chatId, lines.join("\n"), buttons);
  }
}

async function processMeetingReminders(
  ws: Db,
  env: Env,
  user: User,
  chatId: string,
  settings: Settings,
  nowMs: number,
): Promise<void> {
  const cfg = settings.notifications;
  if (!cfg.meeting_reminders || !cfg.meeting_minutes_before.length) return;

  const offsets = [...cfg.meeting_minutes_before].sort((a, b) => b - a);
  const maxOffset = offsets[0] ?? 10;
  const fromIso = new Date(nowMs - 60_000).toISOString();
  const toIso = new Date(nowMs + (maxOffset + 3) * 60_000).toISOString();

  const events = await ws.all(
    `SELECT source_key, item_timestamp, payload_json FROM raw_items
     WHERE source_type = 'calendar' AND item_timestamp >= ? AND item_timestamp <= ?
     ORDER BY item_timestamp ASC LIMIT 40`,
    [fromIso, toIso],
  );
  if (!events.length) return;

  const tz = settings.user.timezone;
  const firstOffset = offsets[0];
  const tokenCache: { token?: string; failed?: boolean } = {};

  for (const row of events) {
    let p: Record<string, unknown> = {};
    try {
      p = JSON.parse(str(row.payload_json) || "{}") as Record<string, unknown>;
    } catch {
      continue;
    }
    if (p.status === "cancelled" || p.my_rsvp === "declined") continue;
    if (typeof p.event_type === "string" && MARKER_EVENTS.has(p.event_type)) continue;

    const start = String(p.start || str(row.item_timestamp) || "");
    // Skip all-day events (no exact start time).
    if (start.length <= 10) continue;
    const startMs = parseIso(start);
    if (Number.isNaN(startMs)) continue;

    const minsLeft = (startMs - nowMs) / 60_000;
    const title = String(p.title || "(Untitled meeting)");
    const meetLink = String(p.meet_link || "");
    const calLink = String(p.link || "");
    const sourceKey = str(row.source_key);

    for (const offset of offsets) {
      // Fire inside a 2-minute window [offset - 2, offset] to survive cron jitter without missing.
      if (minsLeft > offset || minsLeft <= offset - 2) continue;
      // Avoid firing a 10-min alert when the meeting is already 1 min away (e.g. after a late calendar sync).
      const nextSmaller = offsets.find((o) => o < offset);
      if (nextSmaller !== undefined && minsLeft <= nextSmaller) continue;

      const dedupKey = `meeting:${sourceKey}:${start}:${offset}`;
      // Verify live against Google Calendar right before alerting so last-second reschedules/cancellations never false-fire.
      const verified = await verifyCalendarEventLive(
        env,
        ws,
        user,
        settings,
        sourceKey,
        p as Partial<CalendarPayload>,
        tokenCache,
        nowMs,
      );
      if (!verified.stillValid) break;

      if (!(await claimDedup(ws, dedupKey))) continue;

      const liveTitle = verified.payload.title || title;
      const liveMeet = verified.payload.meet_link || meetLink;
      const liveCal = verified.payload.link || calLink;
      const isFirst = offset === firstOffset;
      const startLabel = formatLocalTime(start, tz);
      const lines: string[] = [
        isFirst
          ? `<b>Meeting in ${offset} min:</b> ${escHtml(liveTitle)}`
          : `<b>Starting in ${offset} min:</b> ${escHtml(liveTitle)}`,
        `<i>${escHtml(startLabel)}</i>`,
      ];

      if (isFirst && cfg.meeting_context_on_first) {
        const cleanQuery = liveTitle
          .replace(/[^\p{L}\p{N}\s-]/gu, " ")
          .replace(/\s+/g, " ")
          .trim();
        if (cleanQuery.length >= 2) {
          try {
            const ctx = await getContext(ws, settings, { query: cleanQuery, includeClosed: false });
            if (ctx.open_tasks.length) {
              lines.push("\n<b>Open tasks &amp; commitments</b>");
              for (const t of ctx.open_tasks.slice(0, 4)) {
                lines.push(`• ${escHtml(t.title)} <code>${t.id}</code>`);
              }
            }
            if (ctx.waiting_on_others.length) {
              lines.push("\n<b>Waiting on others</b>");
              for (const w of ctx.waiting_on_others.slice(0, 3)) {
                lines.push(`• ${escHtml(w.title)}${w.who ? ` (${escHtml(w.who)})` : ""}`);
              }
            }
            const latestMeeting = ctx.meetings[0];
            if (latestMeeting?.decisions.length) {
              lines.push(`\n<b>Last decision (${escHtml(latestMeeting.date)})</b>`);
              for (const dec of latestMeeting.decisions.slice(0, 2)) {
                lines.push(`• ${escHtml(dec)}`);
              }
            }
          } catch {
            // Send the meeting alert even if context lookup fails.
          }
        }
      }

      const buttons: InlineButton[][] = [];
      const rowBtns: InlineButton[] = [];
      if (liveMeet) rowBtns.push({ text: "Join Google Meet", url: liveMeet });
      if (liveCal) rowBtns.push({ text: "Calendar", url: liveCal });
      if (rowBtns.length) buttons.push(rowBtns);

      await sendTelegram(env, chatId, lines.join("\n"), buttons);
    }
  }
}

async function processMiddayNudge(ws: Db, env: Env, chatId: string, settings: Settings, day: string): Promise<void> {
  const b = await brief(ws, settings);
  const allOpen = Object.values(b.tiers).flat();
  const overdue = allOpen.filter((t) => (t.overdue ?? 0) > 0);
  const urgent = allOpen.filter((t) => t.priority === "urgent" && (t.overdue ?? 0) === 0);
  const followUps = allOpen.filter(
    (t) => t.kind === "review" && t.re_review && t.tier !== "later" && t.tier !== "stale",
  );
  if (!overdue.length && !urgent.length && !followUps.length) return;
  if (!(await claimDedup(ws, `digest:midday:${day}`))) return;

  const lines = ["<b>Midday check-in</b>"];
  if (overdue.length) {
    lines.push("\n<b>Overdue</b>");
    for (const t of overdue.slice(0, 5)) lines.push(`• ${escHtml(t.title)} <code>${t.id}</code>`);
  }
  if (urgent.length) {
    lines.push("\n<b>Urgent</b>");
    for (const t of urgent.slice(0, 5)) lines.push(`• ${escHtml(t.title)} <code>${t.id}</code>`);
  }
  if (followUps.length) {
    lines.push("\n<b>Follow-up PR reviews</b>");
    for (const t of followUps.slice(0, 4)) lines.push(`• ${escHtml(t.title)} <code>${t.id}</code>`);
  }
  await sendTelegram(env, chatId, lines.join("\n"));
}

async function processEveningCheckin(ws: Db, env: Env, chatId: string, settings: Settings, day: string): Promise<void> {
  const b = await brief(ws, settings);
  const allOpen = Object.values(b.tiers).flat();
  const dueOrPlannedToday = allOpen.filter(
    (t) =>
      t.due_date?.slice(0, 10) === b.today ||
      t.planned_date === b.today ||
      (t.overdue ?? 0) > 0 ||
      (t.scope === "personal" && (t.priority === "urgent" || t.priority === "high")),
  );
  if (!dueOrPlannedToday.length) return;
  if (!(await claimDedup(ws, `digest:evening:${day}`))) return;

  const workItems = dueOrPlannedToday.filter((t) => t.scope !== "personal");
  const personalItems = dueOrPlannedToday.filter((t) => t.scope === "personal");

  const lines = [`<b>End-of-day check-in</b> (${escHtml(b.today)})`];
  if (personalItems.length) {
    lines.push("\n<b>Still open (Personal)</b>");
    for (const t of personalItems.slice(0, 6)) {
      const prog = t.checklist.total ? ` (${t.checklist.done}/${t.checklist.total})` : "";
      lines.push(`• ${escHtml(t.title)}${prog} <code>${t.id}</code>`);
    }
  }
  if (workItems.length) {
    lines.push("\n<b>Still open (Work)</b>");
    for (const t of workItems.slice(0, 8)) {
      lines.push(`• ${escHtml(t.title)} <code>${t.id}</code>`);
    }
  }
  const buttons: InlineButton[][] = [[{ text: "Roll normal tasks to tomorrow", callback_data: "eod:rollover" }]];
  await sendTelegram(env, chatId, lines.join("\n"), buttons);
}

/** Runs every minute from the Cloudflare Worker cron trigger. */
export async function tickNotifications(env: Env, nowMs = Date.now()): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN?.trim()) return;
  const users = (await control(env).all("SELECT * FROM users")).map(toUser);
  const nowIso = new Date(nowMs).toISOString();

  for (const user of users) {
    try {
      const ws = workspace(env, user);
      const tg = await ws.one("SELECT chat_id FROM telegram_connection WHERE id = 1");
      if (!tg) continue;
      const chatId = str(tg.chat_id);
      if (!chatId) continue;

      const { settings } = await loadSettings(ws);
      const cfg = settings.notifications;
      if (!cfg.enabled) continue;

      const tz = settings.user.timezone;
      const lp = localParts(nowMs, tz);
      const isWeekday = lp.weekday >= 1 && lp.weekday <= 5;
      const quiet = inQuietHours(lp.hhmm, cfg.quiet_start, cfg.quiet_end);

      // 1. Custom timed reminders ALWAYS fire (even during quiet hours).
      await processDueReminders(ws, env, chatId, tz, nowIso);

      // 2. Meeting reminders ALWAYS fire (even outside work hours / quiet hours).
      await processMeetingReminders(ws, env, user, chatId, settings, nowMs);

      // 3. Digests & nudges respect quiet hours and weekday settings.
      if (!quiet) {
        if (
          cfg.morning_digest &&
          (!cfg.morning_weekdays_only || isWeekday) &&
          atScheduledTime(lp.hhmm, cfg.morning_time) &&
          (await claimDedup(ws, `digest:morning:${lp.day}`))
        ) {
          await sendTelegram(env, chatId, await formatTodayBriefHtml(ws, tz, "Good morning: Today's Brief"));
        }

        if (cfg.midday_nudge && (!cfg.midday_weekdays_only || isWeekday) && atScheduledTime(lp.hhmm, cfg.midday_time)) {
          await processMiddayNudge(ws, env, chatId, settings, lp.day);
        }

        if (
          cfg.evening_checkin &&
          (!cfg.evening_weekdays_only || isWeekday) &&
          atScheduledTime(lp.hhmm, cfg.evening_time)
        ) {
          await processEveningCheckin(ws, env, chatId, settings, lp.day);
        }
      }
    } catch (err) {
      console.error("notification tick failed for a user", err instanceof Error ? err.message : "unknown");
    }
  }
}
