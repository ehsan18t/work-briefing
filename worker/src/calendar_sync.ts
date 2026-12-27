// Lightweight live Google Calendar sync in the Worker (every 5 min + pre-alert verification).
// Prevents false-positive meeting alerts on reschedules/cancellations and notifies on schedule changes.

import { sha256 } from "./crypto.ts";
import { type Db, DbError, type Stmt, str } from "./db.ts";
import { accessToken, CALENDAR_PREFIX, CURRENT_CALENDAR } from "./google.ts";
import { HttpError } from "./http.ts";
import { parseIso } from "./ranking.ts";
import { formatLocalTime, localDateTimeToUtcIso, localParts } from "./reminders.ts";
import type { Settings } from "./settings.ts";
import { escHtml, type InlineButton, isSafeHttpUrl, sendTelegram } from "./telegram.ts";
import { now, type User } from "./users.ts";

const CAL_API = "https://www.googleapis.com/calendar/v3/calendars";
const MARKER_EVENTS = new Set(["workingLocation", "birthday", "outOfOffice", "focusTime"]);

type CalendarAccess = { token: string; generation: number };
export type TokenCache = { access?: CalendarAccess; failed?: boolean };

const CONNECTED = "EXISTS (SELECT 1 FROM google_connection WHERE id = 1 AND status = 'connected' AND generation = ?)";

async function currentConnection(ws: Db, generation: number): Promise<boolean> {
  return Boolean(await ws.one(`SELECT 1 WHERE ${CONNECTED}`, [generation]));
}

async function commitCalendar(ws: Db, generation: number, statements: Stmt[], guard?: Stmt) {
  try {
    return await ws.tx(statements, {
      sql: guard ? `${CONNECTED} AND (${guard.sql})` : CONNECTED,
      args: [generation, ...(guard?.args ?? [])],
    });
  } catch (err) {
    if (err instanceof DbError && err.guard) return null;
    throw err;
  }
}

// The final local claim is the delivery boundary: we cannot recall an in-flight Telegram request.
export async function claimCalendarAlert(ws: Db, key: string, generation: number): Promise<boolean> {
  return Boolean(
    await ws.one(
      `INSERT OR IGNORE INTO notification_log (dedup_key, sent_at) SELECT ?, ? WHERE ${CONNECTED} RETURNING dedup_key`,
      [key, now(), generation],
    ),
  );
}

export async function releaseCalendarAlert(ws: Db, key: string, generation: number): Promise<void> {
  await ws
    .run(`DELETE FROM notification_log WHERE dedup_key = ? AND ${CONNECTED}`, [key, generation])
    .catch(() => undefined);
}

/** Tracks approximate outbound fetch() subrequests in one Worker cron invocation (Free-tier cap is 50). */
export type SubrequestBudget = { used: number; limit: number };

export function budgetLeft(budget?: SubrequestBudget): number {
  return budget ? Math.max(0, budget.limit - budget.used) : Number.POSITIVE_INFINITY;
}

export function spendBudget(budget?: SubrequestBudget, cost = 1): void {
  if (budget) budget.used += cost;
}

function isTransientTelegramError(err: unknown): boolean {
  if (err instanceof HttpError) {
    const st = err.body?.telegram_status;
    if (typeof st === "number" && st >= 400 && st < 500 && st !== 429) return false;
  }
  return true;
}

function normStamp(iso: string): string {
  const ms = iso.length > 10 ? parseIso(iso) : Number.NaN;
  return Number.isNaN(ms) ? iso : String(ms);
}

export type CalendarAttendeeRecord = {
  name: string;
  email: string;
  status: string;
  self?: boolean;
};

export type CalendarPayload = {
  title: string;
  status: string;
  start: string;
  end: string;
  my_rsvp: string;
  organizer: string;
  organizer_email?: string;
  link: string;
  meet_link: string;
  event_type: string;
  has_call: boolean;
  location?: string;
  description?: string;
  attendees?: string[];
  attendee_records?: CalendarAttendeeRecord[];
  attendee_count?: number;
  attached_docs?: unknown[];
  attached_doc_ids?: string[];
  change_hint?: string;
};

function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

function inQuietWindow(hhmm: string, quietStart: string, quietEnd: string): boolean {
  if (!quietStart || !quietEnd || quietStart === quietEnd) return false;
  const cur = hhmmToMinutes(hhmm);
  const start = hhmmToMinutes(quietStart);
  const end = hhmmToMinutes(quietEnd);
  if (start < end) return cur >= start && cur < end;
  return cur >= start || cur < end;
}

function eventTime(obj: unknown): string {
  if (!obj || typeof obj !== "object") return "";
  const rec = obj as Record<string, unknown>;
  return String(rec.dateTime ?? rec.date ?? "");
}

function summarizeAttendees(
  raw: unknown,
  userEmail: string,
): { myRsvp: string; list: string[]; records: CalendarAttendeeRecord[]; count: number } {
  if (!Array.isArray(raw)) return { myRsvp: "organizer_or_unknown", list: [], records: [], count: 0 };
  const emailLow = userEmail.trim().toLowerCase();
  let myRsvp = "organizer_or_unknown";
  const list: string[] = [];
  const records: CalendarAttendeeRecord[] = [];
  let count = 0;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    const emailRaw = String(a.email ?? "").trim();
    const email = emailRaw.toLowerCase();
    const displayName = String(a.displayName ?? "").trim();
    const name = displayName || emailRaw;
    const resp = String(a.responseStatus || "needsAction");
    const isSelf = a.self === true || (Boolean(emailLow) && Boolean(email) && email === emailLow);
    if (isSelf) myRsvp = resp;
    if (!a.resource) {
      list.push(`${name} (${resp})`);
      count++;
      if (records.length < 30) {
        records.push({
          name,
          email,
          status: resp,
          ...(isSelf ? { self: true } : {}),
        });
      }
    }
  }
  return {
    myRsvp,
    list: list.length > 12 ? [...list.slice(0, 10), `... +${list.length - 10} more`] : list,
    records,
    count,
  };
}

export function buildCalendarPayload(
  event: Record<string, unknown>,
  userEmail: string,
  prev: Partial<CalendarPayload> | null,
): CalendarPayload {
  const status = String(event.status || "confirmed");
  if (status === "cancelled") {
    const out: CalendarPayload = {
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
    if (prev?.attached_docs?.length) out.attached_docs = prev.attached_docs;
    return out;
  }

  const title = String(event.summary || "(Untitled Event)");
  const start = eventTime(event.start);
  const end = eventTime(event.end);
  const guests = summarizeAttendees(event.attendees, userEmail);
  // A partial roster can still contain an authoritative response from the current user.
  const attendees = event.attendeesOmitted && prev?.attendees?.length ? prev.attendees : guests.list;
  const attendeeRecords =
    event.attendeesOmitted && prev?.attendee_records?.length ? prev.attendee_records : guests.records;
  const attendeeCount = event.attendeesOmitted
    ? typeof prev?.attendee_count === "number" && prev.attendee_count > 0
      ? prev.attendee_count
      : undefined
    : guests.count > 0
      ? guests.count
      : undefined;
  const myRsvp =
    event.attendeesOmitted && guests.myRsvp === "organizer_or_unknown" && prev?.my_rsvp ? prev.my_rsvp : guests.myRsvp;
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
  const rawOrgEmail = String(org.email || "")
    .trim()
    .toLowerCase();
  const orgOmittedOrSame = !org.displayName || String(org.displayName) === prev?.organizer;
  const organizerEmail =
    rawOrgEmail || (event.attendeesOmitted && orgOmittedOrSame && prev?.organizer_email ? prev.organizer_email : "");
  const location = String(event.location || "").trim();
  const rawDesc = String(event.description || "").trim();
  const description = rawDesc.length > 1200 ? `${rawDesc.slice(0, 1200).trimEnd()} [... truncated]` : rawDesc;

  const hints: string[] = [];
  if (prev) {
    if (prev.status === "cancelled") hints.push("REINSTATED");
    const prevMs = prev.start && prev.start.length > 10 ? parseIso(prev.start) : Number.NaN;
    const nextMs = start.length > 10 ? parseIso(start) : Number.NaN;
    const moved =
      !Number.isNaN(prevMs) && !Number.isNaN(nextMs) ? Math.abs(nextMs - prevMs) >= 60_000 : prev.start !== start;
    if (prev.start && moved) hints.push(`RESCHEDULED from ${prev.start} to ${start}`);
    if (prev.title && prev.title !== title) hints.push(`RENAMED from '${prev.title}'`);
  }

  const payload: CalendarPayload = {
    title,
    status,
    start,
    end,
    my_rsvp: myRsvp,
    organizer: String(org.displayName || org.email || (event.attendeesOmitted && prev?.organizer) || ""),
    link: String(event.htmlLink || ""),
    meet_link: meetLink,
    event_type: String(event.eventType || "default"),
    has_call: Boolean(meetLink || conf),
  };
  if (organizerEmail) payload.organizer_email = organizerEmail;
  if (location) payload.location = location;
  if (description) payload.description = description;
  if (attendees.length) payload.attendees = attendees;
  if (attendeeRecords.length) payload.attendee_records = attendeeRecords;
  if (attendeeCount !== undefined) payload.attendee_count = attendeeCount;
  if (prev?.attached_docs?.length) payload.attached_docs = prev.attached_docs;
  if (Array.isArray(event.attachments)) {
    const ids = new Set<string>();
    for (const file of event.attachments) {
      if (file?.mimeType === "application/vnd.google-apps.document" && typeof file.fileId === "string" && file.fileId)
        ids.add(file.fileId);
    }
    if (ids.size) payload.attached_doc_ids = [...ids].sort();
  }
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

function utcStamp(start: string, fallbackIso: string, tz: string): string {
  if (!start) return fallbackIso;
  if (start.length === 10) {
    try {
      return localDateTimeToUtcIso(`${start} 00:00`, tz).replace(/\.\d{3}Z$/, "Z");
    } catch {
      return `${start}T00:00:00Z`;
    }
  }
  const ms = parseIso(start);
  return Number.isNaN(ms) ? fallbackIso : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function upsertCalendarStmt(
  sourceKey: string,
  calId: string,
  threadId: string | null,
  payload: CalendarPayload,
  nowIso: string,
  tz: string,
  reversal?: { value: string; raw: string },
): Stmt {
  const itemTs = utcStamp(payload.start, nowIso, tz);
  const serialized = JSON.stringify(payload);
  // A recurring RSVP is keyed by thread, independently from its occurrence.
  if (threadId && sourceKey.startsWith("calendar@")) {
    threadId = `${sourceKey.split(":", 2).join(":")}:series:${threadId}`;
  }
  const modToken = `live-${itemTs}-${payload.status}-${payload.my_rsvp}`;
  // A concurrent retry can announce the move while we fetch. Only revert silently
  // if the exact cache and unannounced intent are still current inside the write.
  if (reversal)
    return {
      sql: `UPDATE raw_items SET thread_id=?, item_timestamp=?, modified_token=?, payload_json=?, fetched_at=?
      WHERE source_type='calendar' AND source_key=? AND payload_json=? AND ${CALENDAR_PREFIX}=?
        AND EXISTS(SELECT 1 FROM meta WHERE key=? AND value=? AND ${UNANNOUNCED})`,
      args: [
        threadId,
        itemTs,
        modToken,
        serialized,
        nowIso,
        sourceKey,
        reversal.raw,
        epochPrefix(sourceKey),
        OUTBOX + sourceKey,
        reversal.value,
      ],
    };
  return {
    sql: `INSERT INTO raw_items (source_key, source_type, thread_id, container, item_timestamp, modified_token, payload_json, processed, fetched_at, queued)
          VALUES (?, 'calendar', ?, ?, ?, ?, ?, 1, ?, 0)
          ON CONFLICT(source_key) DO UPDATE SET
            thread_id = excluded.thread_id,
            item_timestamp = excluded.item_timestamp,
            modified_token = excluded.modified_token,
            payload_json = excluded.payload_json,
            fetched_at = excluded.fetched_at`,
    args: [sourceKey, threadId, calId, itemTs, modToken, serialized, nowIso],
  };
}

function sameAttendeeRecords(
  a: readonly CalendarAttendeeRecord[] | undefined,
  b: readonly CalendarAttendeeRecord[] | undefined,
): boolean {
  const listA = Array.isArray(a) ? a : [];
  const listB = Array.isArray(b) ? b : [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i++) {
    const x = listA[i];
    const y = listB[i];
    if (!x || !y) return false;
    if (x.name !== y.name || x.email !== y.email || x.status !== y.status || Boolean(x.self) !== Boolean(y.self)) {
      return false;
    }
  }
  return true;
}

// Metadata changes must not rewrite series, dedup time or the hosted attachment display list.
function metadataUpdate(
  key: string,
  prev: Partial<CalendarPayload>,
  next: CalendarPayload,
  nowIso: string,
): Stmt | null {
  const docsChanged = JSON.stringify(prev.attached_doc_ids ?? []) !== JSON.stringify(next.attached_doc_ids ?? []);
  const descChanged = (prev.description ?? "") !== (next.description ?? "");
  const peopleChanged =
    (prev.organizer ?? "") !== next.organizer ||
    (prev.organizer_email ?? "") !== (next.organizer_email ?? "") ||
    JSON.stringify(prev.attendees ?? []) !== JSON.stringify(next.attendees ?? []) ||
    !sameAttendeeRecords(prev.attendee_records, next.attendee_records) ||
    (prev.attendee_count ?? null) !== (next.attendee_count ?? null);
  if (!peopleChanged && !descChanged && !docsChanged) return null;
  const patch = {
    ...(peopleChanged && {
      organizer: next.organizer,
      organizer_email: next.organizer_email ?? null,
      attendees: next.attendees ?? null,
      attendee_records: next.attendee_records ?? null,
      attendee_count: next.attendee_count ?? null,
    }),
    ...(descChanged && { description: next.description ?? null }),
    ...(docsChanged && { attached_doc_ids: next.attached_doc_ids ?? null }),
  };
  // A stale observation cannot reattach notes removed by another sync.
  return {
    sql: `UPDATE raw_items SET payload_json = json_patch(payload_json, ?), modified_token = ?, fetched_at = ?
          WHERE source_key = ? AND source_type = 'calendar'
            AND json_extract(payload_json, '$.attached_doc_ids') IS ?`,
    args: [
      JSON.stringify(patch),
      `live-${nowIso}`,
      nowIso,
      key,
      prev.attached_doc_ids ? JSON.stringify(prev.attached_doc_ids) : null,
    ],
  };
}

function isImminentChange(change: CalendarChange, nowMs: number): boolean {
  const twoHours = 2 * 3_600_000;
  const t1 = parseIso(change.kind === "new" ? change.start : change.oldStart);
  const t2 = change.kind === "rescheduled" ? parseIso(change.newStart) : Number.NaN;
  return (
    (!Number.isNaN(t1) && t1 <= nowMs + twoHours && t1 >= nowMs - 15 * 60_000) ||
    (!Number.isNaN(t2) && t2 <= nowMs + twoHours && t2 >= nowMs - 15 * 60_000)
  );
}

// Only verification advances the cache before delivery. Store its intent, not a second copy
// of the event. The current workspace row supplies the title and links at delivery time.
const OUTBOX = "calendar-change:v1:";
const MAX_PENDING = 64;
type StoredChange = {
  nonce: string;
  generation: number;
  recipient: string;
  expires: number;
  created: number;
  fromMs: number;
  toMs: number | null;
};
type PendingChange = StoredChange & { change: Exclude<CalendarChange, { kind: "new" }>; unannounced: boolean };

// An in-flight claim, ambiguous transport outcome or final receipt means the recipient
// might have seen the move. In that case a return to the original time is news too.
const UNANNOUNCED = `json_extract(meta.value,'$.uncertain') IS NULL AND NOT EXISTS (
  SELECT 1 FROM notification_log WHERE dedup_key = 'calchange:' || substr(meta.key,${OUTBOX.length + 1})
    || ':rescheduled:' || json_extract(meta.value,'$.fromMs') || '->' || json_extract(meta.value,'$.toMs'))`;

function eventValidity(event: Record<string, unknown>, fresh: CalendarPayload) {
  if (fresh.status === "cancelled") return "valid";
  const allDay = fresh.start.length === 10;
  const validTime = (value: unknown, iso: string) => {
    const time = value as { date?: unknown; dateTime?: unknown } | null;
    if (time?.date != null && time.dateTime != null) return false;
    if ((allDay ? time?.date : time?.dateTime) !== iso) return false;
    const format = allDay ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}/;
    // parseIso assumes UTC for offsetless times, even when Calendar supplies a separate timeZone.
    if (!allDay && !/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(iso)) return false;
    if (!format.test(iso) || !Number.isFinite(parseIso(iso))) return false;
    const day = iso.slice(0, 10);
    return new Date(day).toISOString().startsWith(day);
  };
  const validStart = validTime(event.start, fresh.start);
  if (
    !validStart ||
    !validTime(event.end, fresh.end) ||
    parseIso(fresh.end) <= parseIso(fresh.start) ||
    (fresh.status !== "confirmed" && fresh.status !== "tentative")
  ) {
    return validStart ? "startOnly" : "invalid";
  }
  return "valid";
}

function sameMinuteWindow(a: string, b: string) {
  return Math.abs(parseIso(a) - parseIso(b)) < 60_000;
}

function stillApplies(intent: PendingChange, payload: CalendarPayload): boolean {
  if (payload.my_rsvp === "declined" || MARKER_EVENTS.has(payload.event_type)) return false;
  return intent.change.kind === "cancelled"
    ? payload.status === "cancelled"
    : intent.change.kind === "rescheduled" &&
        typeof intent.change.newStart === "string" &&
        typeof payload.start === "string" &&
        payload.start.length > 10 &&
        payload.status !== "cancelled" &&
        sameMinuteWindow(payload.start, intent.change.newStart) &&
        !sameMinuteWindow(payload.start, intent.change.oldStart);
}

function epochPrefix(sourceKey: string): string {
  return sourceKey.match(/^calendar@[a-f0-9]{32}:/)?.[0] ?? "";
}

function discardChange(key: string, value: string): Stmt {
  return { sql: "DELETE FROM meta WHERE key = ? AND value = ?", args: [key, value] };
}

export async function notifyCalendarChange(
  ws: Db,
  env: Env,
  chatId: string,
  settings: Settings,
  sourceKey: string,
  payload: CalendarPayload,
  change: CalendarChange,
  generation: number,
  nowMs: number,
  budget?: SubrequestBudget,
  pending?: { value: string; raw: string },
): Promise<void> {
  const tz = settings.user.timezone;
  const cfg = settings.notifications;
  const lp = localParts(nowMs, tz);
  // Respect quiet hours for non-imminent schedule changes (>2h away); always alert on imminent changes.
  if (inQuietWindow(lp.hhmm, cfg.quiet_start, cfg.quiet_end) && !isImminentChange(change, nowMs)) {
    return;
  }

  const stamp =
    change.kind === "rescheduled"
      ? `${normStamp(change.oldStart)}->${normStamp(change.newStart)}`
      : change.kind === "cancelled"
        ? normStamp(change.oldStart)
        : normStamp(change.start);
  const dedupKey = `calchange:${sourceKey}:${change.kind}:${stamp}`;
  spendBudget(budget, 1);
  const key = OUTBOX + sourceKey;
  // A short lease, unlike a final receipt, can be reclaimed after a crash or failed release.
  const lease = pending ? `${new Date(nowMs).toISOString()}|pending:${crypto.randomUUID()}` : "";
  if (pending) {
    const claimed = await ws.one(
      `INSERT INTO notification_log(dedup_key,sent_at) SELECT ?, ? WHERE ${CONNECTED}
         AND ${CALENDAR_PREFIX} = ?
         AND EXISTS (SELECT 1 FROM meta WHERE key = ? AND value = ?)
         AND EXISTS (SELECT 1 FROM raw_items WHERE source_key = ? AND source_type = 'calendar' AND payload_json = ?)
       ON CONFLICT(dedup_key) DO UPDATE SET sent_at = excluded.sent_at
         WHERE sent_at GLOB '*|pending:*' AND substr(sent_at, 1, 24) <= ? RETURNING dedup_key`,
      [
        dedupKey,
        lease,
        generation,
        epochPrefix(sourceKey),
        key,
        pending.value,
        sourceKey,
        pending.raw,
        new Date(nowMs - 5 * 60_000).toISOString(),
      ],
    );
    if (!claimed) return;
  } else if (!(await claimCalendarAlert(ws, dedupKey, generation))) return;

  const buttons: InlineButton[][] = [];
  const rowBtns: InlineButton[] = [];
  if (change.kind !== "cancelled" && isSafeHttpUrl(payload.meet_link)) {
    rowBtns.push({ text: "Join Google Meet", url: payload.meet_link });
  }
  if (isSafeHttpUrl(payload.link)) {
    rowBtns.push({ text: "Calendar", url: payload.link });
  }
  if (rowBtns.length) buttons.push(rowBtns);

  let html: string;
  if (change.kind === "rescheduled") {
    html =
      `<b>Meeting rescheduled:</b> ${escHtml(payload.title)}\n` +
      `Moved from <i>${escHtml(formatLocalTime(change.oldStart, tz))}</i>\n` +
      `To <b>${escHtml(formatLocalTime(pending ? payload.start : change.newStart, tz))}</b>`;
  } else if (change.kind === "cancelled") {
    html =
      `<b>Meeting cancelled:</b> ${escHtml(payload.title)}\n` +
      `<i>Was ${escHtml(formatLocalTime(change.oldStart, tz))}</i>`;
  } else {
    html =
      `<b>New meeting added:</b> ${escHtml(payload.title)}\n` + `<i>${escHtml(formatLocalTime(change.start, tz))}</i>`;
  }
  try {
    spendBudget(budget, 1);
    await sendTelegram(env, chatId, html, buttons);
  } catch (err) {
    if (!pending) {
      if (isTransientTelegramError(err)) {
        spendBudget(budget, 1);
        await releaseCalendarAlert(ws, dedupKey, generation);
      }
      throw err;
    }
    const code = err instanceof HttpError ? (err.body?.telegram_error_code ?? err.body?.telegram_status) : null;
    if (typeof code !== "number" || ![400, 401, 403, 404].includes(code)) {
      spendBudget(budget, 1);
      const release = {
        sql: `DELETE FROM notification_log WHERE dedup_key = ? AND sent_at = ? AND ${CONNECTED}`,
        args: [dedupKey, lease, generation],
      };
      if (typeof code !== "number" || code === 408) {
        await ws.tx([
          release,
          {
            sql: "UPDATE meta SET value=json_set(value,'$.uncertain',1) WHERE key=? AND value=? AND changes()=1",
            args: [key, pending.value],
          },
        ]);
      } else await ws.run(release.sql, release.args);
      return;
    }
  }
  if (pending) {
    spendBudget(budget, 1);
    await commitCalendar(
      ws,
      generation,
      [
        {
          sql: "UPDATE notification_log SET sent_at = ? WHERE dedup_key = ? AND sent_at = ?",
          args: [now(), dedupKey, lease],
        },
        discardChange(key, pending.value),
      ],
      { sql: "EXISTS (SELECT 1 FROM notification_log WHERE dedup_key = ? AND sent_at = ?)", args: [dedupKey, lease] },
    );
  }
}

async function resolveCalendarToken(
  env: Env,
  ws: Db,
  user: User,
  tokenCache: TokenCache,
  budget?: SubrequestBudget,
): Promise<CalendarAccess | null> {
  if (tokenCache.access) return tokenCache.access;
  if (tokenCache.failed) return null;
  if (budgetLeft(budget) < 3) return null;
  try {
    spendBudget(budget, 2);
    const auth = await accessToken(env, ws, user);
    if (auth.scopes.includes("calendar")) {
      tokenCache.access = { token: auth.access_token, generation: auth.generation };
      return tokenCache.access;
    }
    tokenCache.failed = true;
    return null;
  } catch {
    tokenCache.failed = true;
    return null;
  }
}

/** Syncs upcoming Calendar events (now - 2h .. now + 4d) directly in the Worker and alerts on changes. */
export async function syncCalendarLive(
  env: Env,
  ws: Db,
  user: User,
  settings: Settings,
  chatId: string,
  tokenCache: TokenCache,
  nowMs = Date.now(),
  budget?: SubrequestBudget,
): Promise<void> {
  if (!settings.calendar.enabled) return;
  if (budgetLeft(budget) < 6) return;
  const access = await resolveCalendarToken(env, ws, user, tokenCache, budget);
  if (!access) return;
  const { token, generation } = access;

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

  // Combine window rows + seeded container check in ONE Turso HTTP subrequest so quiet weeks never lose "new meeting" alerts.
  spendBudget(budget, 1);
  const [existingRows = [], allContainers = [], connected = [], outbox = []] = await ws.many([
    {
      sql: `SELECT source_key, container, payload_json FROM raw_items
            WHERE source_type = 'calendar' AND ${CURRENT_CALENDAR} AND item_timestamp >= ? AND item_timestamp <= ?
            ORDER BY item_timestamp ASC`,
      args: [new Date(nowMs - 24 * 3_600_000).toISOString(), new Date(nowMs + 5 * 86_400_000).toISOString()],
    },
    { sql: `SELECT DISTINCT container FROM raw_items WHERE source_type = 'calendar' AND ${CURRENT_CALENDAR}` },
    { sql: `SELECT ${CALENDAR_PREFIX} AS prefix WHERE ${CONNECTED}`, args: [generation] },
    {
      sql: `SELECT meta.key, meta.value, r.payload_json, r.container,
            CASE WHEN json_valid(meta.value) THEN ${UNANNOUNCED} ELSE 0 END AS unannounced FROM meta
            LEFT JOIN raw_items r ON r.source_key = substr(meta.key, ${OUTBOX.length + 1}) AND r.source_type = 'calendar'
            WHERE meta.key GLOB '${OUTBOX}*' ORDER BY meta.rowid LIMIT ${MAX_PENDING}`,
    },
  ]);
  if (!connected.length) return;
  const prefix = str(connected[0]?.prefix);
  const prevByKey = new Map<string, CalendarPayload>();
  const existingContainers = new Set<string>(allContainers.map((r) => str(r.container)));
  for (const r of existingRows) {
    existingContainers.add(str(r.container));
    try {
      prevByKey.set(str(r.source_key), JSON.parse(str(r.payload_json) || "{}") as CalendarPayload);
    } catch {
      // ignore corrupt row
    }
  }

  const calIds = (settings.calendar.calendar_ids.length ? settings.calendar.calendar_ids : ["primary"]).slice(0, 4);
  const upsertsByKey = new Map<string, Stmt[]>();
  const retries = new Map<string, { intent: PendingChange; value: string; raw: string; container: string }>();
  const discard: Stmt[] = [];
  // Rotate pending items so a repeatedly failing first destination cannot monopolize a tight tick.
  if (outbox.length) outbox.push(...outbox.splice(0, Math.floor(nowMs / 300_000) % outbox.length));
  const recipient = outbox.length ? await sha256(chatId) : "";
  for (const row of outbox) {
    const key = str(row.key);
    const sourceKey = key.slice(OUTBOX.length);
    const value = str(row.value);
    const raw = str(row.payload_json);
    let intent: PendingChange;
    let payload: CalendarPayload;
    try {
      const stored: StoredChange = JSON.parse(value);
      const oldStart = new Date(stored.fromMs).toISOString();
      intent = {
        ...stored,
        unannounced: Boolean(row.unannounced),
        change:
          stored.toMs === null
            ? { kind: "cancelled", oldStart }
            : { kind: "rescheduled", oldStart, newStart: new Date(stored.toMs).toISOString() },
      };
      payload = JSON.parse(raw);
    } catch {
      discard.push(discardChange(key, value));
      continue;
    }
    if (
      !canAlert ||
      !Number.isFinite(intent.fromMs) ||
      (intent.toMs !== null && !Number.isFinite(intent.toMs)) ||
      !Number.isFinite(intent.expires) ||
      !payload ||
      intent.generation !== generation ||
      intent.recipient !== recipient ||
      epochPrefix(sourceKey) !== prefix ||
      !calIds.includes(str(row.container)) ||
      intent.expires <= nowMs ||
      !stillApplies(intent, payload)
    ) {
      discard.push(discardChange(key, value));
      continue;
    }
    retries.set(sourceKey, { intent, value, raw, container: str(row.container) });
    // Keep the original move as comparison anchor across successive sub-minute cache refreshes.
    prevByKey.set(
      sourceKey,
      intent.change.kind === "rescheduled" ? { ...payload, start: intent.change.newStart } : payload,
    );
  }
  const quiet = inQuietWindow(
    localParts(nowMs, tz).hhmm,
    settings.notifications.quiet_start,
    settings.notifications.quiet_end,
  );
  const healthy = new Set<string>();
  const observed = new Map<string, CalendarPayload>();
  const pendingAlerts: { sourceKey: string; payload: CalendarPayload; change: CalendarChange }[] = [];
  function recordEvent(
    sourceKey: string,
    calId: string,
    threadId: string | null,
    payload: CalendarPayload,
    prev: CalendarPayload | null,
    seeded: boolean,
  ) {
    const change = canAlert ? diffCalendarEvent(prev, payload, nowMs, seeded) : null;
    const prior = retries.get(sourceKey);
    if (
      prior?.intent.unannounced &&
      prior.intent.change.kind === "rescheduled" &&
      change?.kind === "rescheduled" &&
      sameMinuteWindow(prior.intent.change.oldStart, change.newStart)
    ) {
      upsertsByKey.set(sourceKey, [
        upsertCalendarStmt(sourceKey, calId, threadId, payload, nowIso, tz, prior),
        { sql: "DELETE FROM meta WHERE changes()=1 AND key=? AND value=?", args: [OUTBOX + sourceKey, prior.value] },
      ]);
      retries.delete(sourceKey);
      return;
    }
    upsertsByKey.set(sourceKey, [upsertCalendarStmt(sourceKey, calId, threadId, payload, nowIso, tz)]);
    if (change) pendingAlerts.push({ sourceKey, payload, change });
  }
  let vanishedChecked = 0; // Global per-user cap across all calendars to stay within Workers 50-subrequest budget.

  for (const calId of calIds) {
    if (budgetLeft(budget) < 3) break;
    const calendarKey = prefix ? `${prefix}${await sha256(calId)}:` : `calendar:${calId}:`;
    const hadExistingForCal = existingContainers.has(calId);
    const seenKeys = new Set<string>();
    let pageToken = "";
    let fetchComplete = true;
    let readFailed = false;

    // 2 pages of 250 = 500 events over a 4-day window; keeps subrequest usage tight on Free tier.
    for (let page = 0; page < 2; page++) {
      if (budgetLeft(budget) < 3) {
        fetchComplete = false;
        break;
      }
      const params = new URLSearchParams({
        timeMin,
        timeMax,
        singleEvents: "true",
        showDeleted: "true",
        orderBy: "startTime",
        maxResults: "250",
      });
      if (pageToken) params.set("pageToken", pageToken);
      spendBudget(budget, 1);
      const res = await fetch(`${CAL_API}/${encodeURIComponent(calId)}/events?${params}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        readFailed = true;
        fetchComplete = false;
        break;
      }
      const data = (await res.json()) as { items?: Record<string, unknown>[]; nextPageToken?: string };
      for (const event of data.items ?? []) {
        const eventId = String(event.id ?? "");
        if (!eventId) continue;
        const sourceKey = `${calendarKey}${eventId}`;
        seenKeys.add(sourceKey);
        const prev = prevByKey.get(sourceKey) ?? null;
        if (String(event.status || "") === "cancelled" && !prev && !event.summary) continue;

        const payload = buildCalendarPayload(event, userEmail, prev);
        if (retries.has(sourceKey)) {
          if (eventValidity(event, payload) !== "valid") continue;
          observed.set(sourceKey, payload);
        }
        const prevStartMs = prev?.start && prev.start.length > 10 ? parseIso(prev.start) : Number.NaN;
        const nextStartMs = payload.start.length > 10 ? parseIso(payload.start) : Number.NaN;
        const startChanged =
          !Number.isNaN(prevStartMs) && !Number.isNaN(nextStartMs)
            ? Math.abs(nextStartMs - prevStartMs) >= 60_000
            : prev?.start !== payload.start;
        const changed =
          !prev ||
          prev.title !== payload.title ||
          prev.status !== payload.status ||
          startChanged ||
          prev.end !== payload.end ||
          prev.my_rsvp !== payload.my_rsvp ||
          prev.meet_link !== payload.meet_link;
        if (!changed) {
          const update = metadataUpdate(sourceKey, prev, payload, nowIso);
          if (update) upsertsByKey.set(sourceKey, [update]);
          continue;
        }

        const threadId = typeof event.recurringEventId === "string" ? event.recurringEventId : null;
        recordEvent(sourceKey, calId, threadId, payload, prev, hadExistingForCal);
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
      if (page === 1) fetchComplete = false;
    }

    // Detect meetings that disappeared from [now, now + 3.5d] (e.g., rescheduled to next week or hard-deleted).
    if (readFailed) continue;
    healthy.add(calId);
    if ((fetchComplete || retries.size) && hadExistingForCal && vanishedChecked < 4 && budgetLeft(budget) >= 4) {
      const windowEnd = nowMs + 3.5 * 86_400_000;
      // Pending cancellations may never appear in the list again; moves can leave the window.
      const keys = retries.size ? new Set([...retries.keys(), ...prevByKey.keys()]) : prevByKey.keys();
      for (const sourceKey of keys) {
        const prev = prevByKey.get(sourceKey);
        if (!prev) continue;
        if (vanishedChecked >= 4 || budgetLeft(budget) < 4) break;
        if (!sourceKey.startsWith(calendarKey) || seenKeys.has(sourceKey)) continue;
        const retry = retries.get(sourceKey);
        if (retry) {
          if (
            retry.container !== calId ||
            budgetLeft(budget) < 4 + Number(upsertsByKey.size > 0) ||
            (quiet && !isImminentChange(retry.intent.change, nowMs))
          )
            continue;
        } else {
          if (!fetchComplete) continue;
          if (prev.status === "cancelled" || prev.my_rsvp === "declined" || MARKER_EVENTS.has(prev.event_type))
            continue;
          if (!prev.start || prev.start.length <= 10) continue;
          const prevMs = parseIso(prev.start);
          if (Number.isNaN(prevMs) || prevMs < nowMs || prevMs > windowEnd) continue;
        }
        vanishedChecked++;

        const eventId = sourceKey.slice(calendarKey.length);
        spendBudget(budget, 1);
        const evRes = await fetch(`${CAL_API}/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}`, {
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => null);
        if (!evRes) continue;
        let fresh: CalendarPayload;
        let threadId: string | null = null;
        if (evRes.status === 404 || evRes.status === 410) {
          fresh = buildCalendarPayload({ status: "cancelled" }, userEmail, prev);
        } else if (evRes.ok) {
          const ev = (await evRes.json()) as Record<string, unknown>;
          if (retry && ev.id !== eventId) continue;
          fresh = buildCalendarPayload(ev, userEmail, prev);
          if (retry && eventValidity(ev, fresh) !== "valid") continue;
          threadId = typeof ev.recurringEventId === "string" ? ev.recurringEventId : null;
        } else {
          continue;
        }
        if (retry) {
          observed.set(sourceKey, fresh);
          if (stillApplies(retry.intent, fresh)) continue;
        }
        recordEvent(sourceKey, calId, threadId, fresh, prev, true);
      }
    }
  }

  // Filter by quiet hours BEFORE slicing so silenced far-future updates never crowd out imminent alerts
  // or trigger an overflow summary during quiet hours.

  const deliverable = quiet ? pendingAlerts.filter((a) => isImminentChange(a.change, nowMs)) : pendingAlerts;
  const toNotify = deliverable.slice(0, 4);
  const deferredKeys = new Set<string>();

  // Send individual change alerts BEFORE committing their raw_items upsert: if Telegram transiently fails,
  // leaving the previous raw_items row intact lets the next 5-minute sync naturally re-detect and retry it.
  // Permanent 4xx errors (e.g., user blocked bot) still commit raw_items so Web UI & MCP never stay stale.
  for (const a of toNotify) {
    if (budgetLeft(budget) < 4) {
      deferredKeys.add(a.sourceKey);
      continue;
    }
    try {
      await notifyCalendarChange(
        ws,
        env,
        chatId,
        settings,
        a.sourceKey,
        a.payload,
        a.change,
        generation,
        nowMs,
        budget,
      );
    } catch (err) {
      if (isTransientTelegramError(err)) deferredKeys.add(a.sourceKey);
    }
  }
  if (deliverable.length > 4) {
    const extra = deliverable.slice(4);
    if (budgetLeft(budget) < 3) {
      for (const a of extra) deferredKeys.add(a.sourceKey);
    } else {
      spendBudget(budget, 1);
      if (!(await currentConnection(ws, generation))) return;
      const summary =
        `<b>+${extra.length} more calendar updates:</b>\n` +
        extra
          .slice(0, 10)
          .map((a) => `• ${escHtml(a.payload.title)} (${a.change.kind})`)
          .join("\n");
      spendBudget(budget, 1);
      try {
        await sendTelegram(env, chatId, summary);
      } catch (err) {
        if (isTransientTelegramError(err)) {
          for (const a of extra) deferredKeys.add(a.sourceKey);
        }
      }
    }
  }

  // Batch all committed raw_items upserts into one Turso HTTP subrequest (excluding deferred retryable alerts).
  const toCommit: Stmt[] = [];
  for (const [k, statements] of upsertsByKey.entries()) {
    if (!deferredKeys.has(k)) toCommit.push(...statements);
  }
  toCommit.push(...discard);
  for (const [sourceKey, { intent, value, raw, container }] of retries) {
    const latest = observed.get(sourceKey);
    if (!latest || !healthy.has(container) || deferredKeys.has(sourceKey)) continue;
    if (!stillApplies(intent, latest)) {
      toCommit.push(discardChange(OUTBOX + sourceKey, value));
      continue;
    }
    if (budgetLeft(budget) < 3 + Number(toCommit.length > 0)) continue;
    await notifyCalendarChange(ws, env, chatId, settings, sourceKey, latest, intent.change, generation, nowMs, budget, {
      value,
      raw,
    }).catch(() => undefined);
  }
  if (toCommit.length && budgetLeft(budget) >= 1) {
    spendBudget(budget, 1);
    await commitCalendar(ws, generation, toCommit);
  }
}

/**
 * Verifies a single calendar event live with Google right before firing a meeting alert.
 * Cached fallback requires the same connected generation, even when a provider read fails.
 */
export async function verifyCalendarEventLive(
  env: Env,
  ws: Db,
  user: User,
  settings: Settings,
  chatId: string,
  sourceKey: string,
  cached: Partial<CalendarPayload>,
  tokenCache: TokenCache,
  nowMs: number,
  budget?: SubrequestBudget,
  expectedGeneration?: number,
  container?: string,
): Promise<{ stillValid: boolean; live: boolean; payload: CalendarPayload }> {
  const fallback = cached as CalendarPayload;
  const stale = { stillValid: false, live: false, payload: fallback };
  const match = /^calendar(?:@[a-f0-9]{32})?:([^:]+):(.+)$/.exec(sourceKey);
  const scoped = sourceKey.startsWith("calendar@");
  if (scoped && (!container || match?.[1] !== (await sha256(container)))) return stale;
  const minBudget = tokenCache.access ? 5 : 7;
  const access =
    settings.calendar.enabled && match?.[1] && match[2] && budgetLeft(budget) >= minBudget
      ? await resolveCalendarToken(env, ws, user, tokenCache, budget)
      : null;
  const generation = expectedGeneration ?? tokenCache.access?.generation;
  if (generation === undefined || (tokenCache.access && generation !== tokenCache.access.generation)) return stale;

  async function checked(payload: CalendarPayload, live: boolean) {
    if (budgetLeft(budget) < 1 || generation === undefined) return stale;
    spendBudget(budget, 1);
    return (await currentConnection(ws, generation).catch(() => false)) ? { stillValid: true, live, payload } : stale;
  }
  if (!access || !match?.[1] || !match[2]) return checked(fallback, false);
  const calId = scoped ? String(container) : match[1];
  const eventId = match[2];
  const { token } = access;
  const tz = settings.user.timezone;
  const userEmail = settings.user.email || user.email;
  const nowIso = new Date(nowMs).toISOString();
  const canAlert = Boolean(
    chatId &&
      env.TELEGRAM_BOT_TOKEN?.trim() &&
      settings.notifications.enabled &&
      settings.notifications.calendar_change_alerts,
  );

  let event: Record<string, unknown>;
  let fresh: CalendarPayload;
  try {
    spendBudget(budget, 1);
    const res = await fetch(`${CAL_API}/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 404 || res.status === 410) event = { status: "cancelled" };
    else if (!res.ok) return checked(fallback, false);
    else event = (await res.json()) as Record<string, unknown>;
    if (event.id !== undefined && event.id !== eventId) return checked(fallback, false);
    fresh = buildCalendarPayload(event, userEmail, cached);
  } catch {
    return checked(fallback, false);
  }

  const threadId = typeof event.recurringEventId === "string" ? event.recurringEventId : null;
  const cachedMs = cached.start && cached.start.length > 10 ? parseIso(cached.start) : Number.NaN;
  const freshMs = fresh.start.length > 10 ? parseIso(fresh.start) : Number.NaN;
  const moved =
    !Number.isNaN(cachedMs) && !Number.isNaN(freshMs)
      ? Math.abs(freshMs - cachedMs) >= 60_000
      : Boolean(cached.start && fresh.start && fresh.start !== cached.start);

  // Cancellations may be tombstones. Never overwrite a usable cache with a partial event.
  if (fresh.status !== "cancelled") {
    const validity = eventValidity(event, fresh);
    if (validity !== "valid") {
      if (fresh.my_rsvp === "declined" || (validity === "startOnly" && moved)) return stale;
      return checked(fallback, false);
    }
  }

  if (fresh.status !== cached.status || moved || fresh.my_rsvp !== cached.my_rsvp || fresh.title !== cached.title) {
    spendBudget(budget, 1);
    const stmt = upsertCalendarStmt(sourceKey, calId, threadId, fresh, nowIso, tz);
    const detected = canAlert ? diffCalendarEvent(cached, fresh, nowMs, true) : null;
    const diff = detected?.kind === "new" ? null : detected;
    const changes = [stmt];
    const key = OUTBOX + sourceKey;
    let value = "";
    if (diff) {
      const fromMs = parseIso(diff.oldStart);
      const toMs = diff.kind === "rescheduled" ? parseIso(diff.newStart) : null;
      const recipient = await sha256(chatId);
      value = JSON.stringify({
        nonce: crypto.randomUUID(),
        generation,
        recipient,
        created: nowMs,
        fromMs,
        toMs,
        expires: Math.min(nowMs + 86_400_000, Math.max(fromMs, toMs ?? fromMs) + 10 * 60_000),
      } satisfies StoredChange);
      // A second verification can see a reversal before the next periodic tick.
      // Consume that unresolved move OR queue a new one, in the same transaction as its cache write.
      if (toMs !== null)
        changes.push({
          sql: `DELETE FROM meta WHERE key=? AND json_extract(value,'$.generation')=?
             AND json_extract(value,'$.recipient')=? AND json_extract(value,'$.expires')>?
             AND abs(json_extract(value,'$.toMs') - ?) < 60000
             AND abs(json_extract(value,'$.fromMs') - ?) < 60000 AND ${UNANNOUNCED}`,
          args: [key, generation, recipient, nowMs, fromMs, toMs],
        });
      changes.push({
        sql: `INSERT OR REPLACE INTO meta(key,value) SELECT ?,? ${toMs === null ? "" : "WHERE changes()=0"} RETURNING key`,
        args: [key, value],
      });
    } else if (fresh.start.length === 10 && fresh.status !== "cancelled") {
      changes.push({
        sql: "DELETE FROM meta WHERE key=? AND json_extract(value,'$.generation')=? AND abs(json_extract(value,'$.toMs')-?)<60000",
        args: [key, generation, Number.isFinite(cachedMs) ? cachedMs : null],
      });
    }
    // A late verification must not replace a newer move or its pending notification.
    const guard = {
      sql: `${CALENDAR_PREFIX} = ? AND EXISTS (SELECT 1 FROM raw_items WHERE source_type = 'calendar'
            AND source_key = ? AND json_extract(payload_json,'$.start') IS ? AND json_extract(payload_json,'$.status') IS ?
            AND json_extract(payload_json,'$.my_rsvp') IS ?)
            AND NOT EXISTS (SELECT 1 FROM meta WHERE key=? AND json_extract(value,'$.created')>?)
            ${diff ? `AND (SELECT count(*) FROM meta WHERE key GLOB '${OUTBOX}*' AND key <> ?) < ${MAX_PENDING}` : ""}`,
      args: [
        epochPrefix(sourceKey),
        sourceKey,
        cached.start ?? null,
        cached.status ?? null,
        cached.my_rsvp ?? null,
        key,
        nowMs,
        ...(diff ? [key] : []),
      ],
    };
    const committed = await commitCalendar(ws, generation, changes, guard).catch(() => null);
    if (!committed) return stale;
    if (diff && committed.at(-1)?.length && budgetLeft(budget) >= 3) {
      await notifyCalendarChange(ws, env, chatId, settings, sourceKey, fresh, diff, generation, nowMs, budget, {
        value,
        raw: JSON.stringify(fresh),
      }).catch(() => undefined);
    }
    return {
      stillValid: fresh.status !== "cancelled" && fresh.my_rsvp !== "declined" && !moved,
      live: true,
      payload: fresh,
    };
  }
  if (fresh.status === "cancelled" || fresh.my_rsvp === "declined") return stale;
  const update = metadataUpdate(sourceKey, cached, fresh, nowIso);
  if (update) {
    spendBudget(budget, 1);
    if (!(await commitCalendar(ws, generation, [update]).catch(() => false))) return stale;
    return { stillValid: true, live: true, payload: fresh };
  }
  return checked(fresh, true);
}
