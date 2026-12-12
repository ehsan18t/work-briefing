// Timed reminders (R-001, R-002, ...) and notification settings mutations.

import { REPEAT_RULES, type ReminderView, type RepeatRule, type Settings } from "../../shared/types.ts";
import { type Db, DbError, num, type Row, type Stmt, str } from "./db.ts";
import { HttpError } from "./http.ts";
import { SettingsError, validate } from "./settings.ts";
import { loadSettings } from "./tasks.ts";
import { now } from "./users.ts";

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

/** Advances a YYYY-MM-DD date by one cycle of `rule` without clamping to today (preserves anchor weekday/day-of-month). */
function stepRuleDate(ymd: string, rule: RepeatRule): string {
  const [y, mo, d] = ymd.split("-").map(Number);
  const base = new Date(Date.UTC(y ?? 2026, (mo ?? 1) - 1, d ?? 1));
  if (rule === "daily") {
    base.setUTCDate(base.getUTCDate() + 1);
  } else if (rule === "weekdays") {
    base.setUTCDate(base.getUTCDate() + 1);
    while (base.getUTCDay() === 0 || base.getUTCDay() === 6) base.setUTCDate(base.getUTCDate() + 1);
  } else if (rule === "weekly") {
    base.setUTCDate(base.getUTCDate() + 7);
  } else if (rule === "monthly") {
    const targetDay = base.getUTCDate();
    base.setUTCDate(1);
    base.setUTCMonth(base.getUTCMonth() + 1);
    const lastDay = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
    base.setUTCDate(Math.min(targetDay, lastDay));
  }
  return base.toISOString().slice(0, 10);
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

/**
 * Returns the latest recurring occurrence strictly AFTER `remindAtIso` and `<= nowMs` in O(1),
 * or `null` if the next occurrence has not arrived yet. Never loops over years.
 */
export function latestDueRecurringIso(remindAtIso: string, rule: RepeatRule, tz: string, nowMs: number): string | null {
  const baseMs = Date.parse(remindAtIso);
  if (Number.isNaN(baseMs)) return null;
  const anchor = localParts(baseMs, tz);
  const firstNextDay = stepRuleDate(anchor.day, rule);
  const firstNextIso = localDateTimeToUtcIso(`${firstNextDay} ${anchor.hhmm}`, tz);
  if (Date.parse(firstNextIso) > nowMs) return null;

  const cur = localParts(nowMs, tz);
  let candidateDay = cur.day;
  if (rule === "daily") {
    const iso = localDateTimeToUtcIso(`${candidateDay} ${anchor.hhmm}`, tz);
    if (Date.parse(iso) <= nowMs) return iso;
    return localDateTimeToUtcIso(`${addCalendarDays(candidateDay, -1)} ${anchor.hhmm}`, tz);
  }
  if (rule === "weekdays") {
    for (let back = 0; back < 5; back++) {
      const d = addCalendarDays(cur.day, -back);
      const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
      if (wd === 0 || wd === 6) continue;
      const iso = localDateTimeToUtcIso(`${d} ${anchor.hhmm}`, tz);
      if (Date.parse(iso) <= nowMs) return iso;
    }
    return firstNextIso;
  }
  if (rule === "weekly") {
    const offset = (cur.weekday - anchor.weekday + 7) % 7;
    candidateDay = addCalendarDays(cur.day, -offset);
    const iso = localDateTimeToUtcIso(`${candidateDay} ${anchor.hhmm}`, tz);
    if (Date.parse(iso) <= nowMs) return iso;
    return localDateTimeToUtcIso(`${addCalendarDays(candidateDay, -7)} ${anchor.hhmm}`, tz);
  }
  if (rule === "monthly") {
    const targetDom = Number(anchor.day.slice(8, 10)) || 1;
    const cy = Number(cur.day.slice(0, 4));
    const cm = Number(cur.day.slice(5, 7));
    const thisMonth = monthDateClamped(cy, cm, targetDom);
    const iso = localDateTimeToUtcIso(`${thisMonth} ${anchor.hhmm}`, tz);
    if (Date.parse(iso) <= nowMs) return iso;
    const prevMonth = monthDateClamped(cy, cm - 1, targetDom);
    return localDateTimeToUtcIso(`${prevMonth} ${anchor.hhmm}`, tz);
  }
  return firstNextIso;
}

/**
 * Advances a recurring reminder's timestamp from its original local wall-clock anchor
 * in O(1) until it falls strictly after `afterMs`, preserving original weekday / day-of-month
 * and never skipping a future same-day occurrence.
 */
export function advanceReminderUtcIso(remindAtIso: string, rule: RepeatRule, tz: string, afterMs = Date.now()): string {
  const baseMs = Date.parse(remindAtIso) || afterMs;
  const anchor = localParts(baseMs, tz);
  const firstNextDay = stepRuleDate(anchor.day, rule);
  const firstNextIso = localDateTimeToUtcIso(`${firstNextDay} ${anchor.hhmm}`, tz);
  if (Date.parse(firstNextIso) > afterMs) return firstNextIso;

  const latestDue = latestDueRecurringIso(remindAtIso, rule, tz, afterMs);
  if (latestDue) {
    const latestParts = localParts(Date.parse(latestDue), tz);
    if (rule === "monthly") {
      // Preserve the original anchor day-of-month (29/30/31) instead of clamping drift from short months like Feb.
      const targetDom = Number(anchor.day.slice(8, 10)) || 1;
      const ly = Number(latestParts.day.slice(0, 4));
      const lm = Number(latestParts.day.slice(5, 7));
      const candidate = localDateTimeToUtcIso(`${monthDateClamped(ly, lm + 1, targetDom)} ${anchor.hhmm}`, tz);
      if (Date.parse(candidate) > afterMs) return candidate;
      return localDateTimeToUtcIso(`${monthDateClamped(ly, lm + 2, targetDom)} ${anchor.hhmm}`, tz);
    }
    const nextDay = stepRuleDate(latestParts.day, rule);
    const candidate = localDateTimeToUtcIso(`${nextDay} ${anchor.hhmm}`, tz);
    if (Date.parse(candidate) > afterMs) return candidate;
    return localDateTimeToUtcIso(`${stepRuleDate(nextDay, rule)} ${anchor.hhmm}`, tz);
  }
  return firstNextIso;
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
  await getReminder(ws, id);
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
): Promise<boolean> {
  const row = await ws.one(
    `UPDATE reminders SET remind_at = ?, sent_at = NULL, updated_at = ?
     WHERE id = ? AND remind_at = ? AND sent_at = ? AND done_at IS NULL RETURNING id`,
    [nextIso, now(), id, remindAt, sentAt],
  );
  return !!row;
}

/** Completion of one observed occurrence, reusable in a linked plan's guarded transaction. */
export function reminderCompletionWrite(existing: ReminderView, tz: string): Stmt | null {
  const at = now();
  if (existing.repeat_rule) {
    const nextIso = advanceReminderUtcIso(existing.remind_at, existing.repeat_rule, tz, Date.now());
    return {
      sql: "UPDATE reminders SET remind_at = ?, sent_at = NULL, done_at = NULL, updated_at = ? WHERE id = ? AND remind_at = ? RETURNING *",
      args: [nextIso, at, existing.id, existing.remind_at],
    };
  }
  if (existing.done_at) return null;
  return {
    sql: "UPDATE reminders SET done_at = ?, updated_at = ? WHERE id = ? AND done_at IS NULL RETURNING *",
    args: [at, at, existing.id],
  };
}

export async function completeReminder(
  ws: Db,
  id: string,
  tz: string,
  expectedRemindAt?: string,
): Promise<{ reminder: ReminderView; alreadyHandled: boolean }> {
  const existing = await getReminder(ws, id);
  if (expectedRemindAt && Date.parse(existing.remind_at) !== Date.parse(expectedRemindAt)) {
    return { reminder: existing, alreadyHandled: true };
  }
  const write = reminderCompletionWrite(existing, tz);
  if (!write) return { reminder: existing, alreadyHandled: true };
  const res = await ws.tx([write]);
  const row = res[0]?.[0];
  if (!row) return { reminder: await getReminder(ws, id), alreadyHandled: true };
  return { reminder: reminderView(row), alreadyHandled: false };
}

export async function deleteReminder(ws: Db, id: string): Promise<void> {
  const res = await ws.tx([{ sql: "DELETE FROM reminders WHERE id = ? RETURNING id", args: [id] }]);
  if (!res[0]?.length) throw new HttpError(404, "not_found", `Reminder ${id} was not found.`);
}

/** Updates only the notifications block of settings and saves with validation and optimistic concurrency. */
export async function updateNotificationSettings(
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
