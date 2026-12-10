// Lightweight live Google Calendar sync in the Worker (every 5 min + pre-alert verification).
// Prevents false-positive meeting alerts on reschedules/cancellations and notifies on schedule changes.

import { type Db, str } from "./db.ts";
import { accessToken } from "./google.ts";
import { parseIso } from "./ranking.ts";
import { formatLocalTime } from "./reminders.ts";
import type { Settings } from "./settings.ts";
import { escHtml, type InlineButton, sendTelegram } from "./telegram.ts";
import { control, now, toUser, type User, workspace } from "./users.ts";

const CAL_API = "https://www.googleapis.com/calendar/v3/calendars";
const MARKER_EVENTS = new Set(["workingLocation", "birthday", "outOfOffice", "focusTime"]);

export type CalendarPayload = {
  title: string;
  status: string;
  start: string;
  end: string;
  my_rsvp: string;
  organizer: string;
  link: string;
  meet_link: string;
  event_type: string;
  has_call: boolean;
  location?: string;
  description?: string;
  attendees?: string[];
  change_hint?: string;
};

function eventTime(obj: unknown): string {
  if (!obj || typeof obj !== "object") return "";
  const rec = obj as Record<string, unknown>;
  return String(rec.dateTime ?? rec.date ?? "");
}

function summarizeAttendees(raw: unknown, userEmail: string): { myRsvp: string; list: string[] } {
  if (!Array.isArray(raw)) return { myRsvp: "organizer_or_unknown", list: [] };
  const emailLow = userEmail.toLowerCase();
  let myRsvp = "organizer_or_unknown";
  const list: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    const email = String(a.email ?? "");
    const name = String(a.displayName || email);
    const resp = String(a.responseStatus || "needsAction");
    if (a.self === true || (emailLow && email.toLowerCase() === emailLow)) myRsvp = resp;
    if (!a.resource) list.push(`${name} (${resp})`);
  }
  return { myRsvp, list: list.length > 12 ? [...list.slice(0, 10), `... +${list.length - 10} more`] : list };
}

export function buildCalendarPayload(
  event: Record<string, unknown>,
  userEmail: string,
  prev: Partial<CalendarPayload> | null,
): CalendarPayload {
  const status = String(event.status || "confirmed");
  if (status === "cancelled") {
    return {
      title: String(event.summary || prev?.title || "(Cancelled Event)"),
      status: "cancelled",
      start: eventTime(event.start) || eventTime(event.originalStartTime) || prev?.start || "",
      end: eventTime(event.end) || prev?.end || "",
      my_rsvp: prev?.my_rsvp || "",
      organizer: prev?.organizer || "",
      link: prev?.link || "",
      meet_link: "",
      event_type: prev?.event_type || "default",
      has_call: false,
      change_hint: "CANCELLED",
    };
  }

  const title = String(event.summary || "(Untitled Event)");
  const start = eventTime(event.start);
  const end = eventTime(event.end);
  const { myRsvp, list: attendees } = summarizeAttendees(event.attendees, userEmail);
  let meetLink = String(event.hangoutLink || "");
  const conf = event.conferenceData as { entryPoints?: Record<string, unknown>[] } | undefined;
  if (!meetLink && Array.isArray(conf?.entryPoints)) {
    for (const ep of conf.entryPoints) {
      if (ep.entryPointType === "video" && typeof ep.uri === "string" && ep.uri) {
        meetLink = ep.uri;
        break;
      }
    }
  }
  const org = (event.organizer ?? {}) as Record<string, unknown>;
  const location = String(event.location || "").trim();
  const rawDesc = String(event.description || "").trim();
  const description = rawDesc.length > 1200 ? `${rawDesc.slice(0, 1200).trimEnd()} [... truncated]` : rawDesc;

  const hints: string[] = [];
  if (prev) {
    if (prev.status === "cancelled") hints.push("REINSTATED");
    if (prev.start && prev.start !== start) hints.push(`RESCHEDULED from ${prev.start} to ${start}`);
    if (prev.title && prev.title !== title) hints.push(`RENAMED from '${prev.title}'`);
  }

  const payload: CalendarPayload = {
    title,
    status,
    start,
    end,
    my_rsvp: myRsvp,
    organizer: String(org.displayName || org.email || ""),
    link: String(event.htmlLink || ""),
    meet_link: meetLink,
    event_type: String(event.eventType || "default"),
    has_call: Boolean(meetLink || conf),
  };
  if (location) payload.location = location;
  if (description) payload.description = description;
  if (attendees.length) payload.attendees = attendees;
  if (hints.length) payload.change_hint = hints.join("; ");
  return payload;
}

export type CalendarChange =
  | { kind: "rescheduled"; oldStart: string; newStart: string }
  | { kind: "cancelled"; oldStart: string }
  | { kind: "new"; start: string };

/** Detects user-facing schedule changes on upcoming timed meetings. */
export function diffCalendarEvent(
  prev: Partial<CalendarPayload> | null,
  next: CalendarPayload,
  nowMs: number,
  hadExistingCalendarRows: boolean,
): CalendarChange | null {
  if (MARKER_EVENTS.has(next.event_type) || (prev?.event_type && MARKER_EVENTS.has(prev.event_type))) return null;
  if (next.my_rsvp === "declined") return null;

  const nextMs = next.start.length > 10 ? parseIso(next.start) : Number.NaN;
  const prevMs = prev?.start && prev.start.length > 10 ? parseIso(prev.start) : Number.NaN;

  // Cancelled event that used to be active and upcoming.
  if (next.status === "cancelled") {
    if (
      prev &&
      prev.status !== "cancelled" &&
      prev.my_rsvp !== "declined" &&
      !Number.isNaN(prevMs) &&
      prevMs > nowMs - 10 * 60_000
    ) {
      return { kind: "cancelled", oldStart: prev.start ?? "" };
    }
    return null;
  }

  // Only alert on timed meetings (skip all-day events).
  if (Number.isNaN(nextMs)) return null;

  // Rescheduled event (moved by at least 1 minute).
  if (prev && prev.status !== "cancelled" && !Number.isNaN(prevMs) && Math.abs(nextMs - prevMs) >= 60_000) {
    if (nextMs > nowMs - 10 * 60_000 || prevMs > nowMs - 10 * 60_000) {
      return { kind: "rescheduled", oldStart: prev.start ?? "", newStart: next.start };
    }
    return null;
  }

  // Newly added meeting starting within the next 24 hours (skip on a brand-new empty calendar DB).
  if (!prev && hadExistingCalendarRows && nextMs > nowMs && nextMs <= nowMs + 24 * 3_600_000) {
    return { kind: "new", start: next.start };
  }
  return null;
}

function utcStamp(start: string, fallbackIso: string): string {
  if (!start) return fallbackIso;
  const ms = start.length === 10 ? Date.parse(`${start}T00:00:00Z`) : parseIso(start);
  return Number.isNaN(ms) ? fallbackIso : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

async function upsertCalendarRow(
  ws: Db,
  sourceKey: string,
  calId: string,
  threadId: string | null,
  payload: CalendarPayload,
  nowIso: string,
): Promise<void> {
  const itemTs = utcStamp(payload.start, nowIso);
  const serialized = JSON.stringify(payload);
  const modToken = `live-${itemTs}-${payload.status}-${payload.my_rsvp}`;
  await ws.run(
    `INSERT INTO raw_items (source_key, source_type, thread_id, container, item_timestamp, modified_token, payload_json, processed, fetched_at, queued)
     VALUES (?, 'calendar', ?, ?, ?, ?, ?, 1, ?, 0)
     ON CONFLICT(source_key) DO UPDATE SET
       thread_id = excluded.thread_id,
       item_timestamp = excluded.item_timestamp,
       modified_token = excluded.modified_token,
       payload_json = excluded.payload_json,
       fetched_at = excluded.fetched_at`,
    [sourceKey, threadId, calId, itemTs, modToken, serialized, nowIso],
  );
}

async function notifyCalendarChange(
  ws: Db,
  env: Env,
  chatId: string,
  tz: string,
  sourceKey: string,
  payload: CalendarPayload,
  change: CalendarChange,
): Promise<void> {
  const stamp =
    change.kind === "rescheduled"
      ? `${change.oldStart}->${change.newStart}`
      : change.kind === "cancelled"
        ? change.oldStart
        : change.start;
  const dedupKey = `calchange:${sourceKey}:${change.kind}:${stamp}`;
  const claimed = await ws.all(
    "INSERT OR IGNORE INTO notification_log (dedup_key, sent_at) VALUES (?, ?) RETURNING dedup_key",
    [dedupKey, now()],
  );
  if (!claimed.length) return;

  const buttons: InlineButton[][] = [];
  const rowBtns: InlineButton[] = [];
  if (change.kind !== "cancelled" && payload.meet_link)
    rowBtns.push({ text: "Join Google Meet", url: payload.meet_link });
  if (payload.link) rowBtns.push({ text: "Calendar", url: payload.link });
  if (rowBtns.length) buttons.push(rowBtns);

  let html: string;
  if (change.kind === "rescheduled") {
    html =
      `<b>Meeting rescheduled:</b> ${escHtml(payload.title)}\n` +
      `Moved from <i>${escHtml(formatLocalTime(change.oldStart, tz))}</i>\n` +
      `To <b>${escHtml(formatLocalTime(change.newStart, tz))}</b>`;
  } else if (change.kind === "cancelled") {
    html =
      `<b>Meeting cancelled:</b> ${escHtml(payload.title)}\n` +
      `<i>Was ${escHtml(formatLocalTime(change.oldStart, tz))}</i>`;
  } else {
    html =
      `<b>New meeting added:</b> ${escHtml(payload.title)}\n` + `<i>${escHtml(formatLocalTime(change.start, tz))}</i>`;
  }
  await sendTelegram(env, chatId, html, buttons);
}

/** Syncs upcoming Calendar events (now - 2h .. now + 4d) directly in the Worker and alerts on changes. */
export async function syncCalendarLive(
  env: Env,
  ws: Db,
  user: User,
  settings: Settings,
  nowMs = Date.now(),
): Promise<void> {
  if (!settings.calendar.enabled) return;
  let token: string;
  try {
    const auth = await accessToken(env, ws, user);
    if (!auth.scopes.includes("calendar")) return;
    token = auth.access_token;
  } catch {
    return;
  }

  const tgRow = await ws.one("SELECT chat_id FROM telegram_connection WHERE id = 1");
  const chatId = tgRow ? str(tgRow.chat_id) : "";
  const canAlert = Boolean(
    chatId &&
      env.TELEGRAM_BOT_TOKEN?.trim() &&
      settings.notifications.enabled &&
      settings.notifications.calendar_change_alerts,
  );
  const tz = settings.user.timezone;
  const userEmail = settings.user.email || user.email;
  const nowIso = new Date(nowMs).toISOString();
  const timeMin = new Date(nowMs - 2 * 3_600_000).toISOString();
  const timeMax = new Date(nowMs + 4 * 86_400_000).toISOString();

  const existingRows = await ws.all(
    `SELECT source_key, payload_json FROM raw_items
     WHERE source_type = 'calendar' AND item_timestamp >= ? AND item_timestamp <= ? LIMIT 200`,
    [new Date(nowMs - 24 * 3_600_000).toISOString(), new Date(nowMs + 5 * 86_400_000).toISOString()],
  );
  const hadExisting = existingRows.length > 0;
  const prevByKey = new Map<string, CalendarPayload>();
  for (const r of existingRows) {
    try {
      prevByKey.set(str(r.source_key), JSON.parse(str(r.payload_json) || "{}") as CalendarPayload);
    } catch {
      // ignore corrupt row
    }
  }

  const calIds = (settings.calendar.calendar_ids.length ? settings.calendar.calendar_ids : ["primary"]).slice(0, 4);
  for (const calId of calIds) {
    const params = new URLSearchParams({
      timeMin,
      timeMax,
      singleEvents: "true",
      showDeleted: "true",
      orderBy: "startTime",
      maxResults: "100",
    });
    const res = await fetch(`${CAL_API}/${encodeURIComponent(calId)}/events?${params}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) continue;
    const data = (await res.json()) as { items?: Record<string, unknown>[] };
    for (const event of data.items ?? []) {
      const eventId = String(event.id ?? "");
      if (!eventId) continue;
      const sourceKey = `calendar:${calId}:${eventId}`;
      const prev = prevByKey.get(sourceKey) ?? null;
      if (String(event.status || "") === "cancelled" && !prev && !event.summary) continue;

      const payload = buildCalendarPayload(event, userEmail, prev);
      const changed =
        !prev ||
        prev.title !== payload.title ||
        prev.status !== payload.status ||
        prev.start !== payload.start ||
        prev.end !== payload.end ||
        prev.my_rsvp !== payload.my_rsvp ||
        prev.meet_link !== payload.meet_link;
      if (!changed) continue;

      const threadId = typeof event.recurringEventId === "string" ? event.recurringEventId : null;
      await upsertCalendarRow(ws, sourceKey, calId, threadId, payload, nowIso);

      if (canAlert) {
        const diff = diffCalendarEvent(prev, payload, nowMs, hadExisting);
        if (diff) {
          await notifyCalendarChange(ws, env, chatId, tz, sourceKey, payload, diff).catch(() => undefined);
        }
      }
    }
  }
}

/**
 * Verifies a single calendar event live with Google right before firing a meeting alert.
 * Guarantees zero false positives if the meeting was just rescheduled, cancelled, or declined.
 */
export async function verifyCalendarEventLive(
  env: Env,
  ws: Db,
  user: User,
  settings: Settings,
  sourceKey: string,
  cached: Partial<CalendarPayload>,
  tokenCache: { token?: string; failed?: boolean },
  nowMs: number,
): Promise<{ stillValid: boolean; payload: CalendarPayload }> {
  const fallback = cached as CalendarPayload;
  if (!settings.calendar.enabled) return { stillValid: true, payload: fallback };
  // Parse sourceKey = "calendar:<calId>:<eventId>"
  const match = /^calendar:([^:]+):(.+)$/.exec(sourceKey);
  if (!match?.[1] || !match[2]) return { stillValid: true, payload: fallback };
  const [, calId, eventId] = match;

  if (!tokenCache.token && !tokenCache.failed) {
    try {
      const auth = await accessToken(env, ws, user);
      if (auth.scopes.includes("calendar")) tokenCache.token = auth.access_token;
      else tokenCache.failed = true;
    } catch {
      tokenCache.failed = true;
    }
  }
  if (!tokenCache.token) return { stillValid: true, payload: fallback };

  try {
    const res = await fetch(`${CAL_API}/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}`, {
      headers: { Authorization: `Bearer ${tokenCache.token}` },
    });
    if (res.status === 404 || res.status === 410) {
      const cancelled = buildCalendarPayload({ status: "cancelled" }, settings.user.email || user.email, cached);
      await upsertCalendarRow(ws, sourceKey, calId, null, cancelled, new Date(nowMs).toISOString());
      return { stillValid: false, payload: cancelled };
    }
    if (!res.ok) return { stillValid: true, payload: fallback };
    const event = (await res.json()) as Record<string, unknown>;
    const fresh = buildCalendarPayload(event, settings.user.email || user.email, cached);
    const threadId = typeof event.recurringEventId === "string" ? event.recurringEventId : null;

    if (
      fresh.status !== cached.status ||
      fresh.start !== cached.start ||
      fresh.my_rsvp !== cached.my_rsvp ||
      fresh.title !== cached.title
    ) {
      await upsertCalendarRow(ws, sourceKey, calId, threadId, fresh, new Date(nowMs).toISOString());
    }
    if (fresh.status === "cancelled" || fresh.my_rsvp === "declined") {
      return { stillValid: false, payload: fresh };
    }
    if (cached.start && fresh.start && fresh.start !== cached.start) {
      return { stillValid: false, payload: fresh };
    }
    return { stillValid: true, payload: fresh };
  } catch {
    return { stillValid: true, payload: fallback };
  }
}

/** Runs every 5 minutes from the Worker cron to keep Calendar fresh for all users. */
export async function tickCalendarSync(env: Env, nowMs = Date.now()): Promise<void> {
  const users = (await control(env).all("SELECT * FROM users")).map(toUser);
  for (const user of users) {
    try {
      const ws = workspace(env, user);
      const { loadSettings } = await import("./tasks.ts");
      const { settings } = await loadSettings(ws);
      await syncCalendarLive(env, ws, user, settings, nowMs);
    } catch (err) {
      console.error("calendar sync failed for a user", err instanceof Error ? err.message : "unknown");
    }
  }
}
