// 1-minute notification scheduler: meeting alerts (always fire, even outside work hours),
// custom timed reminders (always fire, with recurring auto-advance), and morning/midday/EOD digests.

import {
  budgetLeft,
  type CalendarPayload,
  claimCalendarAlert,
  releaseCalendarAlert,
  type SubrequestBudget,
  spendBudget,
  type TokenCache,
  verifyCalendarEventLive,
} from "./calendar_sync.ts";
import { type Db, type Row, type Stmt, str } from "./db.ts";
import { CURRENT_CALENDAR } from "./google.ts";
import { HttpError } from "./http.ts";
import { getMeetingBriefForAlert } from "./meeting_context.ts";
import { processMoneyCronAlerts } from "./money_telegram.ts";
import { dueDay, parseIso } from "./ranking.ts";
import {
  addCalendarDays,
  formatLocalTime,
  latestDueRecurringIso,
  localParts,
  REMINDER_WITH_ANCHOR,
  rememberLegacyAnchor,
  reminderView,
} from "./reminders.ts";
import type { Settings } from "./settings.ts";
import { brief } from "./tasks.ts";
import { escHtml, formatTodayBriefHtml, type InlineButton, isSafeHttpUrl, sendTelegram } from "./telegram.ts";
import { now, type User } from "./users.ts";

const MARKER_EVENTS = new Set(["workingLocation", "birthday", "outOfOffice", "focusTime"]);
const MAX_REMINDERS_PER_TICK = 6;
const RECURRING_PAGE_SIZE = 32;
const RECURRING_CURSOR = "reminders:recurring-scan";
const READ_CURSOR = "SELECT value FROM meta WHERE key = ?";

// A terminal rejection consumes only this occurrence. Keep it eligible for
// the recurring scan, without presenting the failed delivery as Sent or Done.
const FAILURE_PREFIX = "reminder-failure:";
const TERMINAL = `EXISTS (SELECT 1 FROM meta WHERE key = '${FAILURE_PREFIX}' || reminders.id
  AND json_extract(value, '$.remind_at') = reminders.remind_at)`;

// The batch is not transactional. Keep the starting key and its candidates in
// one snapshot, including an empty final page that must clear its own key.
function recurringPage(fromCheckpoint: boolean): string {
  const page = `SELECT id, remind_at, sent_at, repeat_rule, recurrence_anchor
    FROM (${REMINDER_WITH_ANCHOR}) AS reminders
    WHERE done_at IS NULL AND (sent_at IS NOT NULL OR ${TERMINAL}) AND repeat_rule <> '' AND remind_at <= ?
      AND (remind_at, id) > (SELECT COALESCE(json_extract(start, '$[0]'), ''),
        COALESCE(json_extract(start, '$[1]'), '') FROM scan)
    ORDER BY remind_at, id LIMIT ${RECURRING_PAGE_SIZE}`;
  if (!fromCheckpoint) return `WITH scan(start) AS (SELECT ?) ${page}`;
  return `WITH scan(start) AS (SELECT (${READ_CURSOR})), candidates AS (${page})
    SELECT scan.start, candidates.* FROM scan LEFT JOIN candidates ON true ORDER BY remind_at, id`;
}

export function isWeekdayDay(day: string): boolean {
  const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
  return wd >= 1 && wd <= 5;
}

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

/**
 * Checks whether current local HH:MM is at or 1 minute past target HH:MM (handles midnight wrap 23:59 -> 00:00).
 * Returns the logical dedup day (yesterday if wrapped across midnight).
 */
export function matchScheduledTime(
  curHhmm: string,
  targetHhmm: string,
  curDay: string,
): { matched: boolean; dedupDay: string } {
  const cur = hhmmToMinutes(curHhmm);
  const target = hhmmToMinutes(targetHhmm);
  const diff = (cur - target + 1440) % 1440;
  if (diff !== 0 && diff !== 1) return { matched: false, dedupDay: curDay };
  const wrapped = cur < target;
  return { matched: true, dedupDay: wrapped ? addCalendarDays(curDay, -1) : curDay };
}

async function claimDedup(ws: Db, key: string): Promise<boolean> {
  const res = await ws.all(
    "INSERT OR IGNORE INTO notification_log (dedup_key, sent_at) VALUES (?, ?) RETURNING dedup_key",
    [key, now()],
  );
  return res.length > 0;
}

async function releaseDedup(ws: Db, key: string): Promise<void> {
  await ws.run("DELETE FROM notification_log WHERE dedup_key = ?", [key]).catch(() => undefined);
}

async function sendReminderAlert(
  env: Env,
  chatId: string,
  tz: string,
  r: ReturnType<typeof reminderView>,
  nowIso: string,
): Promise<void> {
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

  const remindMs = Date.parse(r.remind_at);
  const doneToken = Number.isFinite(remindMs) ? `${r.id}:${remindMs}` : r.id;
  const row: InlineButton[] = [{ text: "Done", callback_data: `rem:done:${doneToken}` }];
  // A distinct prefix keeps older handlers from interpreting a new button as an unguarded snooze.
  const occurrence = `${r.id}:${remindMs}:${Date.parse(nowIso)}`;
  if (Number.isFinite(remindMs) && new TextEncoder().encode(`rem:at:${occurrence}:15`).length <= 64) {
    row.push(
      { text: "+15m", callback_data: `rem:at:${occurrence}:15` },
      { text: "+1h", callback_data: `rem:at:${occurrence}:60` },
      { text: "Tomorrow 9am", callback_data: `rem:at:${occurrence}:am` },
    );
  }
  await sendTelegram(env, chatId, lines.join("\n"), [row]);
}

async function dispatchReminder(
  ws: Db,
  env: Env,
  chatId: string,
  tz: string,
  r: ReturnType<typeof reminderView>,
  nowIso: string,
  budget?: SubrequestBudget,
): Promise<void> {
  try {
    spendBudget(budget, 1);
    await sendReminderAlert(env, chatId, tz, r, nowIso);
  } catch (err) {
    const body = err instanceof HttpError && err.code === "telegram_error" ? err.body : undefined;
    const code = body?.telegram_error_code ?? body?.telegram_status;
    const status = typeof code === "number" && code >= 400 && code < 600 ? code : null;
    // Only known permanent rejections after Telegram's plain-text fallback
    // consume an occurrence. Rate limits, timeouts and unknowns stay retryable.
    const terminal = status !== null && [400, 401, 403, 404].includes(status);
    spendBudget(budget, 1);
    const statements: Stmt[] = [
      {
        sql: `UPDATE reminders SET sent_at = NULL
              WHERE id = ? AND remind_at = ? AND sent_at = ? AND done_at IS NULL RETURNING id`,
        args: [r.id, r.remind_at, nowIso],
      },
    ];
    if (terminal) {
      statements.push({
        sql: "INSERT OR REPLACE INTO meta(key, value) SELECT ?, ? WHERE changes() = 1",
        args: [FAILURE_PREFIX + r.id, JSON.stringify({ remind_at: r.remind_at, status })],
      });
    }
    try {
      const [released] = terminal ? await ws.tx(statements) : await ws.many(statements);
      const disposition = released?.length ? (terminal ? "terminal" : "retry") : "superseded";
      console.error("reminder send failed", { disposition, status });
    } catch {
      console.error("reminder send failed", { disposition: "release_failed", status });
    }
  }
}

async function processDueReminders(
  ws: Db,
  env: Env,
  chatId: string,
  tz: string,
  nowMs: number,
  nowIso: string,
  dueRows: Row[],
  firstPage: Row[],
  savedCursor: string | null,
  budget?: SubrequestBudget,
): Promise<void> {
  let sent = 0;
  // Bound both CPU and subrequests. A busy workspace resumes after the last
  // examined key, never past a due occurrence we lacked budget to claim.
  let cursor = savedCursor;
  let page = firstPage;
  scan: for (let n = 1; ; n++) {
    for (const row of page) {
      if (sent >= MAX_REMINDERS_PER_TICK) break scan;
      const r = reminderView(row);
      const anchor = str(row.recurrence_anchor);
      const fireIso = r.repeat_rule && latestDueRecurringIso(r.remind_at, r.repeat_rule, tz, nowMs, anchor);
      // Claim, dispatch, and possible failed-send release.
      if (fireIso && budgetLeft(budget) < 3) break scan;
      cursor = JSON.stringify([r.remind_at, r.id]);
      if (!fireIso) continue;
      spendBudget(budget, 1);
      const claim = {
        sql: `UPDATE reminders SET remind_at = ?, sent_at = ?, updated_at = ?
       WHERE id = ? AND remind_at = ? AND sent_at IS ? AND repeat_rule = ? AND done_at IS NULL
         AND (sent_at IS NOT NULL OR ${TERMINAL}) RETURNING *`,
        args: [fireIso, nowIso, nowIso, r.id, r.remind_at, r.sent_at, r.repeat_rule],
      };
      const updated = anchor
        ? await ws.all(claim.sql, claim.args)
        : (await ws.tx([claim, rememberLegacyAnchor(r.id, r.remind_at, tz)]))[0];
      if (!updated?.[0]) continue;
      sent++;
      await dispatchReminder(ws, env, chatId, tz, reminderView(updated[0]), nowIso, budget);
    }
    if (page.length < RECURRING_PAGE_SIZE) {
      cursor = null;
      break;
    }
    // Leave room for checkpointing and a pending one-time reminder.
    if (n >= 4 || sent >= MAX_REMINDERS_PER_TICK || budgetLeft(budget) < (dueRows.length ? 5 : 2)) break;
    spendBudget(budget, 1);
    page = await ws.all(recurringPage(false), [cursor, nowIso]);
  }

  // A concurrent tick may have advanced the scan since the initial batch.
  const reserve = dueRows.length && sent < MAX_REMINDERS_PER_TICK && budgetLeft(budget) >= 3 ? 3 : 0;
  if (cursor !== savedCursor && budgetLeft(budget) > reserve) {
    spendBudget(budget, 1);
    if (cursor) {
      await ws.run(`INSERT OR REPLACE INTO meta(key, value) SELECT ?, ? WHERE (${READ_CURSOR}) IS ?`, [
        RECURRING_CURSOR,
        cursor,
        RECURRING_CURSOR,
        savedCursor,
      ]);
    } else {
      await ws.run("DELETE FROM meta WHERE key = ? AND value = ?", [RECURRING_CURSOR, savedCursor]);
    }
  }

  // 2. Fire newly due reminders up to per-tick cap (any remaining fire on the next 1-minute tick).
  for (const row of dueRows) {
    if (sent >= MAX_REMINDERS_PER_TICK || budgetLeft(budget) < 3) break;
    const r = reminderView(row);
    spendBudget(budget, 1);
    // A snooze or completion can win after the batch read. Send only the occurrence won by this write.
    const [claimed] = await ws.all(
      `UPDATE reminders SET sent_at = ?, updated_at = ?
       WHERE id = ? AND remind_at = ? AND sent_at IS NULL AND done_at IS NULL AND NOT ${TERMINAL} RETURNING *`,
      [nowIso, nowIso, r.id, r.remind_at],
    );
    if (!claimed) continue;
    sent++;
    await dispatchReminder(ws, env, chatId, tz, reminderView(claimed), nowIso, budget);
  }
}

async function processMeetingReminders(
  ws: Db,
  env: Env,
  user: User,
  chatId: string,
  settings: Settings,
  tokenCache: TokenCache,
  eventRows: Row[],
  existingDedupKeys: Set<string>,
  nowMs: number,
  budget?: SubrequestBudget,
  hasMeetingBriefs?: boolean,
): Promise<void> {
  const cfg = settings.notifications;
  if (!cfg.meeting_reminders || !cfg.meeting_minutes_before.length || !eventRows.length) return;

  const offsets = [...cfg.meeting_minutes_before].sort((a, b) => b - a);
  const tz = settings.user.timezone;
  const firstOffset = offsets[0];

  for (const row of eventRows) {
    if (budgetLeft(budget) < 3) break;
    let p: Record<string, unknown> = {};
    try {
      p = JSON.parse(str(row.payload_json) || "{}") as Record<string, unknown>;
    } catch {
      continue;
    }
    if (p.status === "cancelled" || p.my_rsvp === "declined") continue;
    if (typeof p.event_type === "string" && MARKER_EVENTS.has(p.event_type)) continue;

    const start = String(p.start || str(row.item_timestamp) || "");
    if (start.length <= 10) continue;
    const startMs = parseIso(start);
    if (Number.isNaN(startMs)) continue;

    const minsLeft = (startMs - nowMs) / 60_000;
    const title = String(p.title || "(Untitled meeting)");
    const meetLink = String(p.meet_link || "");
    const calLink = String(p.link || "");
    const sourceKey = str(row.source_key);
    const generation = Number(row.generation);

    for (const offset of offsets) {
      if (budgetLeft(budget) < 3) break;
      // Fire inside a 2-minute window [offset - 2, offset] to survive cron jitter without missing.
      if (minsLeft > offset || minsLeft <= offset - 2) continue;
      const nextSmaller = offsets.find((o) => o < offset);
      if (nextSmaller !== undefined && minsLeft <= nextSmaller) continue;

      const dedupKey = `meeting:${sourceKey}:${startMs}:${offset}`;
      // Skip live Google verification if this alert already fired on the previous minute's tick!
      if (existingDedupKeys.has(dedupKey)) continue;

      const verified = await verifyCalendarEventLive(
        env,
        ws,
        user,
        settings,
        chatId,
        sourceKey,
        p as Partial<CalendarPayload>,
        tokenCache,
        nowMs,
        budget,
        generation,
        str(row.container),
      );
      if (!verified.stillValid || budgetLeft(budget) < 3) break;

      const liveTitle = verified.payload.title || title;
      const liveMeet = verified.payload.meet_link || meetLink;
      const liveCal = verified.payload.link || calLink;
      const isFirst = offset === firstOffset;
      const startLabel = formatLocalTime(verified.live ? verified.payload.start : start, tz);
      const lines: string[] = [
        isFirst
          ? `<b>Meeting in ${offset} min:</b> ${escHtml(liveTitle)}`
          : `<b>Starting in ${offset} min:</b> ${escHtml(liveTitle)}`,
        `<i>${escHtml(startLabel)}</i>`,
      ];

      if (!verified.live) lines.unshift("<b>Cached calendar time, not verified</b>");

      if (isFirst && cfg.meeting_context_on_first && budgetLeft(budget) >= 4) {
        try {
          spendBudget(budget, 1);
          const ctx = await getMeetingBriefForAlert(
            ws,
            {
              source_key: sourceKey,
              container: str(row.container),
              thread_id: str(row.thread_id),
              payload: { ...p, ...verified.payload, title: liveTitle },
            },
            settings,
            hasMeetingBriefs === undefined ? undefined : { hasMeetingBriefs },
          );
          if (ctx.prep_bullets.length) {
            lines.push("\n<b>Prep points</b>");
            for (const bullet of ctx.prep_bullets.slice(0, 3)) {
              const taskRefs = bullet.refs.filter((r) => /^T-\d+$/i.test(r));
              const missingRefs = taskRefs.filter((r) => !bullet.text.includes(r));
              const inlineText = escHtml(bullet.text).replace(/\b(T-\d+)\b/g, "<code>$1</code>");
              const suffix = missingRefs.length
                ? ` ${missingRefs.map((r) => `<code>${escHtml(r)}</code>`).join(" ")}`
                : "";
              lines.push(`• ${inlineText}${suffix}`);
            }
          } else {
            if (ctx.open_tasks.length) {
              lines.push("\n<b>You owe this meeting</b>");
              for (const t of ctx.open_tasks.slice(0, 3)) {
                const why = t.reason ? ` — <i>${escHtml(t.reason)}</i>` : "";
                lines.push(`• ${escHtml(t.title)} <code>${escHtml(t.id)}</code>${why}`);
              }
            }
            if (ctx.waiting_on_others.length) {
              lines.push("\n<b>Waiting on others</b>");
              for (const w of ctx.waiting_on_others.slice(0, 2)) {
                const who = w.who ? ` (${escHtml(w.who)})` : "";
                lines.push(`• ${escHtml(w.title)}${who}`);
              }
            }
            const latestMeeting = ctx.latest_meeting;
            if (latestMeeting) {
              const sessionItems: string[] = [];
              for (const q of latestMeeting.open_questions) {
                if (sessionItems.length < 2) sessionItems.push(`? ${q}`);
              }
              for (const d of latestMeeting.decisions) {
                if (sessionItems.length < 2) sessionItems.push(d);
              }
              if (sessionItems.length) {
                const label = latestMeeting.date ? ` (${escHtml(latestMeeting.date)})` : "";
                lines.push(`\n<b>Last session${label}</b>`);
                for (const item of sessionItems) {
                  lines.push(`• ${escHtml(item)}`);
                }
              }
            }
          }
        } catch {
          // Send the meeting alert even if context lookup fails.
        }
      }

      const buttons: InlineButton[][] = [];
      const rowBtns: InlineButton[] = [];
      if (isSafeHttpUrl(liveMeet)) rowBtns.push({ text: "Join Google Meet", url: liveMeet });
      if (isSafeHttpUrl(liveCal)) rowBtns.push({ text: "Calendar", url: liveCal });
      if (rowBtns.length) buttons.push(rowBtns);

      spendBudget(budget, 1);
      if (!(await claimCalendarAlert(ws, dedupKey, generation))) continue;
      existingDedupKeys.add(dedupKey);
      try {
        spendBudget(budget, 1);
        await sendTelegram(env, chatId, lines.join("\n"), buttons);
      } catch (err) {
        spendBudget(budget, 1);
        await releaseCalendarAlert(ws, dedupKey, generation);
        console.error("meeting alert send failed", err instanceof Error ? err.message : "unknown");
      }
    }
  }
}

async function processMiddayNudge(
  ws: Db,
  env: Env,
  chatId: string,
  settings: Settings,
  day: string,
  existingDedupKeys: Set<string>,
  budget?: SubrequestBudget,
): Promise<void> {
  const dedupKey = `digest:midday:${day}`;
  if (existingDedupKeys.has(dedupKey)) return;
  if (budgetLeft(budget) < 3) return;
  spendBudget(budget, 1);
  const b = await brief(ws, settings);
  const allOpen = Object.values(b.tiers).flat();
  const overdue = allOpen.filter((t) => (t.overdue ?? 0) > 0);
  const urgent = allOpen.filter((t) => t.priority === "urgent" && (t.overdue ?? 0) === 0);
  const followUps = allOpen.filter(
    (t) => t.kind === "review" && t.re_review && t.tier !== "later" && t.tier !== "stale",
  );
  if (!overdue.length && !urgent.length && !followUps.length) return;
  spendBudget(budget, 1);
  if (!(await claimDedup(ws, dedupKey))) return;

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
  try {
    spendBudget(budget, 1);
    await sendTelegram(env, chatId, lines.join("\n"));
  } catch (err) {
    spendBudget(budget, 1);
    await releaseDedup(ws, dedupKey);
    throw err;
  }
}

async function processEveningCheckin(
  ws: Db,
  env: Env,
  chatId: string,
  settings: Settings,
  day: string,
  existingDedupKeys: Set<string>,
  budget?: SubrequestBudget,
): Promise<void> {
  const dedupKey = `digest:evening:${day}`;
  if (existingDedupKeys.has(dedupKey)) return;
  if (budgetLeft(budget) < 3) return;
  spendBudget(budget, 1);
  const b = await brief(ws, settings);
  const tz = settings.user.timezone;
  const allOpen = Object.values(b.tiers).flat();
  const dueOrPlannedToday = allOpen.filter(
    (t) =>
      (t.due_date ? dueDay(t.due_date, tz) === b.today : false) ||
      t.planned_date === b.today ||
      (t.overdue ?? 0) > 0 ||
      (t.scope === "personal" && (t.priority === "urgent" || t.priority === "high")),
  );
  if (!dueOrPlannedToday.length) return;
  spendBudget(budget, 1);
  if (!(await claimDedup(ws, dedupKey))) return;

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
  try {
    spendBudget(budget, 1);
    await sendTelegram(env, chatId, lines.join("\n"), buttons);
  } catch (err) {
    spendBudget(budget, 1);
    await releaseDedup(ws, dedupKey);
    throw err;
  }
}

/** Runs every minute for one Telegram-linked user using a single batched Turso read. */
export async function tickNotificationsForUser(
  env: Env,
  ws: Db,
  user: User,
  chatId: string,
  settings: Settings,
  tokenCache: TokenCache,
  nowMs = Date.now(),
  pruneLog = false,
  budget?: SubrequestBudget,
): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN?.trim() || !chatId) return;
  const cfg = settings.notifications;
  if (!cfg.enabled) return;
  if (budgetLeft(budget) < 2) return;

  const nowIso = new Date(nowMs).toISOString();
  const tz = settings.user.timezone;
  const lp = localParts(nowMs, tz);
  const quiet = inQuietHours(lp.hhmm, cfg.quiet_start, cfg.quiet_end);

  const offsets = [...cfg.meeting_minutes_before].sort((a, b) => b - a);
  const maxOffset = offsets[0] ?? 10;
  const fromIso = new Date(nowMs - 60_000).toISOString();
  const toIso = new Date(nowMs + (maxOffset + 3) * 60_000).toISOString();
  const recentLogSince = new Date(nowMs - 4 * 86_400_000).toISOString();

  // Combine the initial per-minute reads into ONE Turso HTTP subrequest.
  const stmts = [
    {
      sql: `SELECT * FROM reminders
            WHERE done_at IS NULL AND sent_at IS NULL AND remind_at <= ? AND NOT ${TERMINAL}
            ORDER BY remind_at ASC LIMIT 20`,
      args: [nowIso],
    },
    {
      sql: recurringPage(true),
      args: [RECURRING_CURSOR, nowIso],
    },
    {
      sql: `SELECT source_key, container, thread_id, item_timestamp, payload_json, generation FROM raw_items
            JOIN google_connection ON google_connection.id = 1 AND google_connection.status = 'connected'
            WHERE source_type = 'calendar' AND ${CURRENT_CALENDAR} AND item_timestamp >= ? AND item_timestamp <= ?
            ORDER BY item_timestamp ASC LIMIT 40`,
      args: [fromIso, toIso],
    },
    {
      sql: "SELECT dedup_key FROM notification_log WHERE sent_at >= ?",
      args: [recentLogSince],
    },
    {
      sql: "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'meeting_briefs'",
    },
  ];
  if (pruneLog) {
    stmts.push({
      sql: "DELETE FROM notification_log WHERE dedup_key NOT IN ('tg:ai_armed', 'tg:smart_armed') AND sent_at < ?",
      args: [new Date(nowMs - 35 * 86_400_000).toISOString()],
    });
  }

  spendBudget(budget, 1);
  const [dueRows = [], sentRecurringRows = [], eventRows = [], logRows = [], briefTableRows = []] =
    await ws.many(stmts);
  const existingDedupKeys = new Set(logRows.map((r) => str(r.dedup_key)));
  const hasMeetingBriefs = briefTableRows.length > 0;

  // 1. Custom timed reminders ALWAYS fire (even during quiet hours).
  await processDueReminders(
    ws,
    env,
    chatId,
    tz,
    nowMs,
    nowIso,
    dueRows,
    sentRecurringRows[0]?.id === null ? [] : sentRecurringRows,
    str(sentRecurringRows[0]?.start) || null,
    budget,
  );

  // 2. Meeting reminders ALWAYS fire (even outside work hours / quiet hours).
  await processMeetingReminders(
    ws,
    env,
    user,
    chatId,
    settings,
    tokenCache,
    eventRows,
    existingDedupKeys,
    nowMs,
    budget,
    hasMeetingBriefs,
  );

  // 3. Digests & nudges respect quiet hours and weekday settings (weekday checked on dedupDay for midnight wrap).
  if (!quiet && budgetLeft(budget) >= 3) {
    const morning = matchScheduledTime(lp.hhmm, cfg.morning_time, lp.day);
    if (cfg.morning_digest && morning.matched && (!cfg.morning_weekdays_only || isWeekdayDay(morning.dedupDay))) {
      const mKey = `digest:morning:${morning.dedupDay}`;
      // Reserve claim, brief, send, and a possible release; charge only attempted operations.
      if (!existingDedupKeys.has(mKey) && budgetLeft(budget) >= 4) {
        spendBudget(budget, 1);
        if (await claimDedup(ws, mKey)) {
          try {
            spendBudget(budget, 1);
            const html = await formatTodayBriefHtml(ws, tz, "Good morning: Today's Brief", settings);
            spendBudget(budget, 1);
            await sendTelegram(env, chatId, html);
          } catch (err) {
            spendBudget(budget, 1);
            await releaseDedup(ws, mKey);
            console.error("morning digest send failed", err instanceof Error ? err.message : "unknown");
          }
        }
      }
    }
    if (morning.matched && budgetLeft(budget) >= 4) {
      await processMoneyCronAlerts(
        ws,
        env,
        chatId,
        settings,
        "morning",
        morning.dedupDay,
        existingDedupKeys,
        budget,
      ).catch((err) => console.error("morning money alerts failed", err instanceof Error ? err.message : "unknown"));
    }

    const midday = matchScheduledTime(lp.hhmm, cfg.midday_time, lp.day);
    if (cfg.midday_nudge && midday.matched && (!cfg.midday_weekdays_only || isWeekdayDay(midday.dedupDay))) {
      await processMiddayNudge(ws, env, chatId, settings, midday.dedupDay, existingDedupKeys, budget).catch((err) =>
        console.error("midday nudge failed", err instanceof Error ? err.message : "unknown"),
      );
    }

    const evening = matchScheduledTime(lp.hhmm, cfg.evening_time, lp.day);
    if (cfg.evening_checkin && evening.matched && (!cfg.evening_weekdays_only || isWeekdayDay(evening.dedupDay))) {
      await processEveningCheckin(ws, env, chatId, settings, evening.dedupDay, existingDedupKeys, budget).catch((err) =>
        console.error("evening check-in failed", err instanceof Error ? err.message : "unknown"),
      );
    }
    if (evening.matched && budgetLeft(budget) >= 5) {
      await processMoneyCronAlerts(
        ws,
        env,
        chatId,
        settings,
        "evening",
        evening.dedupDay,
        existingDedupKeys,
        budget,
      ).catch((err) => console.error("evening money alerts failed", err instanceof Error ? err.message : "unknown"));
    }
  }
}
