// Timed reminders (R-001, R-002, ...) and notification settings mutations.

import { REPEAT_RULES, type ReminderView, type RepeatRule, type Settings } from "../../shared/types.ts";
import { sourcePublication } from "./ai_source_publication.ts";
import { type Db, DbError, num, type Row, type Stmt, str } from "./db.ts";
import { HttpError } from "./http.ts";
import { SettingsError, validate } from "./settings.ts";
import { loadSettings } from "./tasks.ts";
import { now, type User } from "./users.ts";

const VALID_REPEATS = new Set<string>(REPEAT_RULES);
const LOCAL_DT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

export function reminderView(row: Row): ReminderView {
  const rep = str(row.repeat_rule);
  return {
    id: str(row.id),
    title: str(row.title),
    notes: str(row.notes),
    task_id: row.task_id === null ? null : str(row.task_id) || null,
    remind_at: str(row.remind_at),
    repeat_rule: VALID_REPEATS.has(rep) ? (rep as RepeatRule) : "",
    sent_at: row.sent_at === null ? null : str(row.sent_at) || null,
    done_at: row.done_at === null ? null : str(row.done_at) || null,
    created_at: str(row.created_at),
    updated_at: str(row.updated_at),
  };
}

/** Local wall-clock parts (YYYY-MM-DD, HH:MM, weekday 0=Sun..6=Sat) in an IANA timezone. */
export function localParts(
  ms: number,
  tz: string,
): { day: string; hhmm: string; hour: number; minute: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const map = new Map(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const hourNum = Number(map.get("hour") ?? "0") % 24;
  const minNum = Number(map.get("minute") ?? "0");
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    day: `${map.get("year")}-${map.get("month")}-${map.get("day")}`,
    hhmm: `${String(hourNum).padStart(2, "0")}:${String(minNum).padStart(2, "0")}`,
    hour: hourNum,
    minute: minNum,
    weekday: wdMap[map.get("weekday") ?? "Mon"] ?? 1,
  };
}

function isValidYmd(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const probe = new Date(Date.UTC(y, mo - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() + 1 === mo && probe.getUTCDate() === d;
}

/** Adds whole calendar days to a YYYY-MM-DD string safely (DST-independent). */
export function addCalendarDays(ymd: string, days: number): string {
  const [y, mo, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y ?? 2026, (mo ?? 1) - 1, (d ?? 1) + days));
  return dt.toISOString().slice(0, 10);
}

function monthDateClamped(year: number, month1: number, targetDom: number): string {
  // Normalize month overflow/underflow cleanly.
  const dt = new Date(Date.UTC(year, month1 - 1, 1));
  const y = dt.getUTCFullYear();
  const m = dt.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const d = Math.min(targetDom, lastDay);
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// Keep the intended wall time separate from the mutable delivery/snooze timestamp.
// A workspace import does not replace meta. No new field reaches ReminderView.
const ANCHOR_PREFIX = "reminder-anchor:";
export const REMINDER_WITH_ANCHOR = `SELECT reminders.*,
  (SELECT value FROM meta WHERE key = '${ANCHOR_PREFIX}' || reminders.id) AS recurrence_anchor FROM reminders`;

function wallTime(ms: number, tz: string): string {
  const local = localParts(ms, tz);
  return `${local.day} ${local.hhmm}`;
}

// Run immediately after a successful move. Legacy rows have no recoverable history
// beyond their last observed local occurrence; a stale claim must not create an anchor.
export function rememberLegacyAnchor(id: string, remindAt: string, tz: string): Stmt {
  return {
    sql: `INSERT OR IGNORE INTO meta (key, value)
          SELECT ?, ? FROM reminders WHERE changes() = 1 AND id = ? AND repeat_rule <> ''`,
    args: [ANCHOR_PREFIX + id, wallTime(Date.parse(remindAt), tz), id],
  };
}

/** Nearest scheduled instant strictly after the boundary, or at/before it.
 * Only this and adjacent cycles matter, regardless of the number of missed deliveries. */
function occurrence(anchor: string, rule: RepeatRule, tz: string, boundary: number, forward: boolean): string {
  // Explicit ISO inputs denote instants: interpret the original instant in the
  // active workspace zone, not the (possibly shifted) most recent delivery.
  if (anchor.endsWith("Z")) anchor = wallTime(Date.parse(anchor), tz);
  const current = localParts(boundary, tz);
  const time = anchor.slice(11);
  const direction = forward ? 1 : -1;
  const at = (day: string) => localDateTimeToUtcIso(`${day} ${time}`, tz);
  const fits = (iso: string) => (forward ? Date.parse(iso) > boundary : Date.parse(iso) <= boundary);
  if (rule === "monthly") {
    const y = Number(current.day.slice(0, 4));
    const m = Number(current.day.slice(5, 7));
    const dom = Number(anchor.slice(8, 10));
    const candidate = at(monthDateClamped(y, m, dom));
    return fits(candidate) ? candidate : at(monthDateClamped(y, m + direction, dom));
  }
  if (rule === "weekly") {
    const weekday = new Date(`${anchor.slice(0, 10)}T12:00:00Z`).getUTCDay();
    const day = addCalendarDays(current.day, weekday - current.weekday);
    const candidate = at(day);
    return fits(candidate) ? candidate : at(addCalendarDays(day, 7 * direction));
  }
  let day = current.day;
  const candidate = at(day);
  if (!fits(candidate)) day = addCalendarDays(day, direction);
  if (rule === "weekdays") {
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (weekday === 0) day = addCalendarDays(day, forward ? 1 : -2);
    if (weekday === 6) day = addCalendarDays(day, forward ? 2 : -1);
  }
  return day === current.day ? candidate : at(day);
}

// A supplied ISO may identify the earlier instance of an ambiguous clock time.
// The zone conversion might resolve to the later one; that is not a second cycle.
function sameOccurrence(baseMs: number, candidateIso: string, tz: string): boolean {
  const candidate = Date.parse(candidateIso);
  return candidate - baseMs < 86_400_000 && wallTime(baseMs, tz) === wallTime(candidate, tz);
}

export function latestDueRecurringIso(
  remindAtIso: string,
  rule: RepeatRule,
  tz: string,
  nowMs: number,
  anchor?: string,
): string | null {
  const baseMs = Date.parse(remindAtIso);
  if (!Number.isFinite(baseMs) || baseMs >= nowMs) return null;
  const latest = occurrence(anchor || wallTime(baseMs, tz), rule, tz, nowMs, false);
  return Date.parse(latest) > baseMs && !sameOccurrence(baseMs, latest, tz) ? latest : null;
}

export function advanceReminderUtcIso(
  remindAtIso: string,
  rule: RepeatRule,
  tz: string,
  afterMs = Date.now(),
  anchor?: string,
): string {
  const parsed = Date.parse(remindAtIso);
  const baseMs = Number.isFinite(parsed) ? parsed : afterMs;
  // An early Done still consumes the observed occurrence; a late Done skips missed cycles.
  const schedule = anchor || wallTime(baseMs, tz);
  const next = occurrence(schedule, rule, tz, Math.max(baseMs, afterMs), true);
  return sameOccurrence(baseMs, next, tz) ? occurrence(schedule, rule, tz, Date.parse(next), true) : next;
}

/** Converts a local wall-clock date+time (YYYY-MM-DD HH:MM) in `tz` to a UTC ISO string. */
export function localDateTimeToUtcIso(value: string, tz: string): string {
  const raw = value.trim();
  // Already has an explicit Z/z or timezone offset.
  if (/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(raw)) {
    const parsed = Date.parse(raw);
    if (Number.isNaN(parsed)) throw new HttpError(422, "invalid", "remind_at must be a valid ISO timestamp.");
    return new Date(parsed).toISOString();
  }
  const m = LOCAL_DT.exec(raw);
  if (!m) {
    throw new HttpError(
      422,
      "invalid",
      "remind_at must be YYYY-MM-DD HH:MM (local time) or an ISO timestamp with timezone.",
    );
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6] ?? "0");
  if (!isValidYmd(y, mo, d) || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) {
    throw new HttpError(422, "invalid", "remind_at is not a valid calendar date and time.");
  }
  const targetUtcGuess = Date.UTC(y, mo - 1, d, hh, mm, ss);
  const wallAsUtc = (ms: number): number => {
    const p = localParts(ms, tz);
    const [py, pmo, pd] = p.day.split("-").map(Number);
    return Date.UTC(py ?? y, (pmo ?? mo) - 1, pd ?? d, p.hour, p.minute, ss);
  };
  let utcMs = targetUtcGuess;
  let lastDiff = 0;
  for (let i = 0; i < 3; i++) {
    const diff = targetUtcGuess - wallAsUtc(utcMs);
    if (diff === 0) return new Date(utcMs).toISOString();
    // On a DST spring-forward nonexistent wall time (e.g. 02:30), the offset flips back and forth.
    // Push forward to the post-transition wall time rather than jumping backward 1 hour.
    if (i > 0 && Math.abs(diff) === Math.abs(lastDiff) && Math.sign(diff) === -Math.sign(lastDiff)) {
      if (diff > 0) utcMs += diff;
      return new Date(utcMs).toISOString();
    }
    utcMs += diff;
    lastDiff = diff;
  }
  return new Date(utcMs).toISOString();
}

export function formatLocalTime(iso: string, tz: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

function checkRepeat(v: unknown): RepeatRule {
  if (v === undefined || v === null || v === "") return "";
  if (typeof v !== "string")
    throw new HttpError(422, "invalid", "repeat_rule must be daily, weekdays, weekly, monthly, or empty.");
  const s = v.trim().toLowerCase();
  if (s === "" || s === "none") return "";
  if (!VALID_REPEATS.has(s))
    throw new HttpError(422, "invalid", "repeat_rule must be daily, weekdays, weekly, monthly, or empty.");
  return s as RepeatRule;
}

export async function listReminders(ws: Db, opts?: { includeDone?: boolean; limit?: number }): Promise<ReminderView[]> {
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
  const rows = await ws.all(
    `SELECT * FROM reminders ${opts?.includeDone ? "" : "WHERE done_at IS NULL"}
     ORDER BY CASE WHEN done_at IS NULL THEN 0 ELSE 1 END, remind_at ASC LIMIT ?`,
    [limit],
  );
  return rows.map(reminderView);
}

export async function getReminder(ws: Db, id: string): Promise<ReminderView> {
  const row = await ws.one("SELECT * FROM reminders WHERE id = ?", [id]);
  if (!row) throw new HttpError(404, "not_found", `Reminder ${id} was not found.`);
  return reminderView(row);
}

export async function addReminder(
  ws: Db,
  tz: string,
  input: {
    title: unknown;
    remind_at: unknown;
    notes?: unknown;
    task_id?: unknown;
    repeat_rule?: unknown;
  },
  onCreate?: Stmt,
): Promise<ReminderView> {
  if (typeof input.title !== "string" || !input.title.trim()) throw new HttpError(422, "invalid", "title is required.");
  const title = input.title.replace(/\s+/g, " ").trim().slice(0, 240);
  if (typeof input.remind_at !== "string" || !input.remind_at.trim())
    throw new HttpError(422, "invalid", "remind_at is required (YYYY-MM-DD HH:MM or ISO timestamp).");
  const remindAt = localDateTimeToUtcIso(input.remind_at, tz);
  const notes = typeof input.notes === "string" ? input.notes.trim().slice(0, 1000) : "";
  let taskId: string | null = null;
  if (input.task_id !== undefined && input.task_id !== null && input.task_id !== "") {
    if (typeof input.task_id !== "string" || !/^[TFLW]-\d{1,6}$/i.test(input.task_id.trim())) {
      throw new HttpError(422, "invalid", "task_id must look like T-001.");
    }
    taskId = input.task_id.trim().toUpperCase();
  }
  const repeat = checkRepeat(input.repeat_rule);
  // Preserve even a nonexistent local time (e.g. 02:30 during spring forward).
  const raw = input.remind_at.trim();
  const anchor = LOCAL_DT.test(raw) ? raw.slice(0, 16).replace("T", " ") : remindAt;

  for (let attempt = 0; attempt < 4; attempt++) {
    const seqRow = await ws.one(
      `SELECT MAX(n) AS seq FROM (
         SELECT COALESCE(MAX(CAST(substr(id, 3) AS INTEGER)), 0) + 1 AS n FROM reminders WHERE id LIKE 'R-%'
         UNION ALL
         SELECT COALESCE(CAST(value AS INTEGER), 1) AS n FROM sync_state WHERE key = 'next_reminder_seq'
       )`,
    );
    const seq = Math.max(num(seqRow?.seq) || 1, 1);
    const id = `R-${String(seq).padStart(3, "0")}`;
    const at = now();
    try {
      const res = await ws.tx(
        [
          {
            sql: `INSERT INTO sync_state (key, value) VALUES ('next_reminder_seq', ?)
                  ON CONFLICT(key) DO UPDATE SET value = CAST(MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)`,
            args: [String(seq + 1)],
          },
          {
            sql: `INSERT INTO reminders (id, title, notes, task_id, remind_at, repeat_rule, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [id, title, notes, taskId, remindAt, repeat, at, at],
          },
          { sql: "SELECT * FROM reminders WHERE id = ?", args: [id] },
          ...(repeat
            ? [{ sql: "INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", args: [ANCHOR_PREFIX + id, anchor] }]
            : []),
          ...(onCreate ? [onCreate] : []),
        ],
        { sql: "NOT EXISTS (SELECT 1 FROM reminders WHERE id = ?)", args: [id] },
      );
      const row = res[2]?.[0];
      if (!row) throw new HttpError(500, "internal", "Reminder could not be read back.");
      return reminderView(row);
    } catch (err) {
      if (err instanceof DbError && err.guard) continue;
      throw err;
    }
  }
  throw new HttpError(503, "busy", "Could not allocate a reminder ID.");
}

export async function snoozeReminder(
  ws: Db,
  id: string,
  tz: string,
  opts: { minutes?: unknown; remind_at?: unknown },
): Promise<ReminderView> {
  const existing = await getReminder(ws, id);
  let nextIso: string;
  if (opts.remind_at !== undefined && opts.remind_at !== null && opts.remind_at !== "") {
    if (typeof opts.remind_at !== "string") {
      throw new HttpError(422, "invalid", "remind_at must be a date/time string.");
    }
    nextIso = localDateTimeToUtcIso(opts.remind_at, tz);
  } else {
    const rawMins = opts.minutes === undefined || opts.minutes === null ? 15 : opts.minutes;
    if (typeof rawMins !== "number" || !Number.isFinite(rawMins)) {
      throw new HttpError(422, "invalid", "minutes must be a finite number.");
    }
    const mins = Math.min(Math.max(Math.round(rawMins), 1), 10_080);
    nextIso = new Date(Date.now() + mins * 60_000).toISOString();
  }
  const at = now();
  const res = await ws.tx([
    {
      sql: "UPDATE reminders SET remind_at = ?, sent_at = NULL, done_at = NULL, updated_at = ? WHERE id = ?",
      args: [nextIso, at, id],
    },
    { sql: "SELECT * FROM reminders WHERE id = ?", args: [id] },
    ...(existing.repeat_rule ? [rememberLegacyAnchor(id, existing.remind_at, tz)] : []),
  ]);
  const row = res[1]?.[0];
  if (!row) throw new HttpError(404, "not_found", `Reminder ${id} was not found.`);
  return reminderView(row);
}

/** A Telegram button can consume only the exact delivery that created it. */
export async function snoozeSentReminder(
  ws: Db,
  id: string,
  remindAt: string,
  sentAt: string,
  nextIso: string,
  tz: string,
): Promise<boolean> {
  const [rows] = await ws.tx([
    {
      sql: `UPDATE reminders SET remind_at = ?, sent_at = NULL, updated_at = ?
     WHERE id = ? AND remind_at = ? AND sent_at = ? AND done_at IS NULL RETURNING id`,
      args: [nextIso, now(), id, remindAt, sentAt],
    },
    rememberLegacyAnchor(id, remindAt, tz),
  ]);
  return !!rows?.length;
}

/** Completion of one observed occurrence, reusable in a linked plan's guarded transaction. */
export function reminderCompletionWrites(row: Row, tz: string): Stmt[] {
  const existing = reminderView(row);
  const at = now();
  if (existing.repeat_rule) {
    const anchor = str(row.recurrence_anchor);
    const nextIso = advanceReminderUtcIso(existing.remind_at, existing.repeat_rule, tz, Date.now(), anchor);
    return [
      {
        sql: "UPDATE reminders SET remind_at = ?, sent_at = NULL, done_at = NULL, updated_at = ? WHERE id = ? AND remind_at = ? RETURNING *",
        args: [nextIso, at, existing.id, existing.remind_at],
      },
      ...(anchor ? [] : [rememberLegacyAnchor(existing.id, existing.remind_at, tz)]),
    ];
  }
  if (existing.done_at) return [];
  return [
    {
      sql: "UPDATE reminders SET done_at = ?, updated_at = ? WHERE id = ? AND done_at IS NULL RETURNING *",
      args: [at, at, existing.id],
    },
  ];
}

export async function completeReminder(
  ws: Db,
  id: string,
  tz: string,
  expectedRemindAt?: string,
): Promise<{ reminder: ReminderView; alreadyHandled: boolean }> {
  const current = await ws.one(`${REMINDER_WITH_ANCHOR} WHERE id = ?`, [id]);
  if (!current) throw new HttpError(404, "not_found", `Reminder ${id} was not found.`);
  const existing = reminderView(current);
  if (expectedRemindAt && Date.parse(existing.remind_at) !== Date.parse(expectedRemindAt)) {
    return { reminder: existing, alreadyHandled: true };
  }
  const writes = reminderCompletionWrites(current, tz);
  if (!writes.length) return { reminder: existing, alreadyHandled: true };
  const res = await ws.tx(writes);
  const row = res[0]?.[0];
  if (!row) return { reminder: await getReminder(ws, id), alreadyHandled: true };
  return { reminder: reminderView(row), alreadyHandled: false };
}

export async function deleteReminder(ws: Db, id: string): Promise<void> {
  const res = await ws.tx([
    { sql: "DELETE FROM reminders WHERE id = ? RETURNING id", args: [id] },
    { sql: "DELETE FROM meta WHERE key = ? AND changes() = 1", args: [ANCHOR_PREFIX + id] },
  ]);
  if (!res[0]?.length) throw new HttpError(404, "not_found", `Reminder ${id} was not found.`);
}

/** Updates only the notifications block of settings and saves with validation and optimistic concurrency. */
export async function updateNotificationSettings(
  env: Env,
  user: User,
  ws: Db,
  patch: Record<string, unknown>,
): Promise<Settings["notifications"]> {
  const loaded = await loadSettings(ws);
  if (loaded.invalid) {
    throw new HttpError(
      409,
      "settings_invalid",
      "Your saved settings could not be read cleanly. Open Settings in the web app to review and save them first.",
    );
  }
  let merged: Settings;
  try {
    merged = validate({
      ...loaded.settings,
      notifications: {
        ...loaded.settings.notifications,
        ...patch,
      },
    });
  } catch (err) {
    if (err instanceof SettingsError) throw new HttpError(422, "invalid", err.message);
    throw err;
  }
  const at = now();
  const payload = JSON.stringify(merged);
  // A partial patch merged with Workspace bytes is never owner publication.
  await sourcePublication(env).invalidateSettings(ws, user);
  try {
    if (loaded.version === 0) {
      await ws.tx(
        [{ sql: "INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, ?)", args: [payload, at] }],
        { sql: "NOT EXISTS (SELECT 1 FROM settings WHERE id = 1)", args: [] },
      );
    } else {
      await ws.tx(
        [
          {
            sql: "UPDATE settings SET version = version + 1, data_json = ?, updated_at = ? WHERE id = 1",
            args: [payload, at],
          },
        ],
        { sql: "(SELECT version FROM settings WHERE id = 1) = ?", args: [loaded.version] },
      );
    }
  } catch (err) {
    if (err instanceof DbError && err.guard) {
      throw new HttpError(409, "conflict", "Settings were updated elsewhere. Please try again.");
    }
    throw err;
  }
  return merged.notifications;
}
