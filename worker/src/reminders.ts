// Timed reminders (R-001, R-002, ...) and notification settings mutations.

import { REPEAT_RULES, type ReminderView, type RepeatRule, type Settings } from "../../shared/types.ts";
import { type Db, DbError, num, type Row, str } from "./db.ts";
import { HttpError } from "./http.ts";
import { dayIn } from "./ranking.ts";
import { validate } from "./settings.ts";
import { loadSettings, nextRecurrenceDate } from "./tasks.ts";
import { now } from "./users.ts";

const VALID_REPEATS = new Set<string>(REPEAT_RULES);
const LOCAL_DT = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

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

/** Converts a local wall-clock date+time (YYYY-MM-DD HH:MM) in `tz` to a UTC ISO string. */
export function localDateTimeToUtcIso(value: string, tz: string): string {
  const raw = value.trim();
  // Already has an explicit Z or timezone offset.
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(raw)) {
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
  const [y, mo, d] = (m[1] ?? "").split("-").map(Number);
  const hh = Number(m[2] ?? "0");
  const mm = Number(m[3] ?? "0");
  const ss = Number(m[4] ?? "0");
  const targetUtcGuess = Date.UTC(y ?? 2026, (mo ?? 1) - 1, d ?? 1, hh, mm, ss);
  // Two-step fixed-point offset solve handles DST transitions accurately.
  let utcMs = targetUtcGuess;
  for (let i = 0; i < 2; i++) {
    const p = localParts(utcMs, tz);
    const [py, pmo, pd] = p.day.split("-").map(Number);
    const asUtc = Date.UTC(py ?? 2026, (pmo ?? 1) - 1, pd ?? 1, p.hour, p.minute, ss);
    utcMs += targetUtcGuess - asUtc;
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
): Promise<ReminderView> {
  if (typeof input.title !== "string" || !input.title.trim()) throw new HttpError(422, "invalid", "title is required.");
  const title = input.title.replace(/\s+/g, " ").trim().slice(0, 240);
  if (typeof input.remind_at !== "string" || !input.remind_at.trim())
    throw new HttpError(422, "invalid", "remind_at is required (YYYY-MM-DD HH:MM or ISO timestamp).");
  const remindAt = localDateTimeToUtcIso(input.remind_at, tz);
  const notes = typeof input.notes === "string" ? input.notes.trim().slice(0, 1000) : "";
  const taskId =
    typeof input.task_id === "string" && /^[TFLW]-\d{1,6}$/.test(input.task_id.trim().toUpperCase())
      ? input.task_id.trim().toUpperCase()
      : null;
  const repeat = checkRepeat(input.repeat_rule);

  for (let attempt = 0; attempt < 4; attempt++) {
    const seqRow = await ws.one(
      "SELECT COALESCE(MAX(CAST(substr(id, 3) AS INTEGER)), 0) + 1 AS seq FROM reminders WHERE id LIKE 'R-%'",
    );
    const seq = num(seqRow?.seq) || 1;
    const id = `R-${String(seq).padStart(3, "0")}`;
    const at = now();
    try {
      const res = await ws.tx(
        [
          {
            sql: `INSERT INTO reminders (id, title, notes, task_id, remind_at, repeat_rule, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [id, title, notes, taskId, remindAt, repeat, at, at],
          },
          { sql: "SELECT * FROM reminders WHERE id = ?", args: [id] },
        ],
        { sql: "NOT EXISTS (SELECT 1 FROM reminders WHERE id = ?)", args: [id] },
      );
      const row = res[1]?.[0];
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
  opts: { minutes?: number; remind_at?: string },
): Promise<ReminderView> {
  await getReminder(ws, id);
  let nextIso: string;
  if (opts.remind_at) {
    nextIso = localDateTimeToUtcIso(opts.remind_at, tz);
  } else {
    const mins = Math.min(Math.max(Math.round(opts.minutes ?? 15), 1), 10_080);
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

export async function completeReminder(ws: Db, id: string, tz: string): Promise<ReminderView> {
  const existing = await getReminder(ws, id);
  const at = now();
  if (existing.repeat_rule) {
    const p = localParts(Date.parse(existing.remind_at) || Date.now(), tz);
    const today = dayIn(Date.now(), tz);
    const nextDay = nextRecurrenceDate(p.day, existing.repeat_rule, today);
    const nextIso = localDateTimeToUtcIso(`${nextDay} ${p.hhmm}`, tz);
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
  const res = await ws.tx([
    { sql: "UPDATE reminders SET done_at = ?, updated_at = ? WHERE id = ?", args: [at, at, id] },
    { sql: "SELECT * FROM reminders WHERE id = ?", args: [id] },
  ]);
  const row = res[1]?.[0];
  if (!row) throw new HttpError(404, "not_found", `Reminder ${id} was not found.`);
  return reminderView(row);
}

export async function deleteReminder(ws: Db, id: string): Promise<void> {
  const res = await ws.tx([{ sql: "DELETE FROM reminders WHERE id = ? RETURNING id", args: [id] }]);
  if (!res[0]?.length) throw new HttpError(404, "not_found", `Reminder ${id} was not found.`);
}

/** Updates only the notifications block of settings and saves with validation. */
export async function updateNotificationSettings(
  ws: Db,
  patch: Record<string, unknown>,
): Promise<Settings["notifications"]> {
  const loaded = await loadSettings(ws);
  const merged: Settings = validate({
    ...loaded.settings,
    notifications: {
      ...loaded.settings.notifications,
      ...patch,
    },
  });
  const at = now();
  await ws.tx([
    {
      sql: `INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, ?)
            ON CONFLICT(id) DO UPDATE SET version = version + 1, data_json = excluded.data_json, updated_at = excluded.updated_at`,
      args: [JSON.stringify(merged), at],
    },
  ]);
  return merged.notifications;
}
