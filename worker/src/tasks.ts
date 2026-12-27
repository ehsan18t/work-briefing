// Task operations shared by the website and MCP. Every call is scoped to one workspace database.

import {
  addChecklistItems,
  appendText,
  checklistSummary,
  parseChecklist,
  resetChecklist,
  toggleChecklistItems,
} from "../../shared/checklist.ts";
import { index, parse, type Query, score, trigrams } from "../../shared/search.ts";
import {
  type Brief,
  type ClosedNoteView,
  type Evidence,
  NOTE_TYPES,
  PRIORITY_LEVELS,
  type Priority,
  REPEAT_RULES,
  type RepeatRule,
  TASK_SCOPES,
  type TaskScope,
  type TaskView,
  type UpcomingMeeting,
} from "../../shared/types.ts";
import { stripMeetingTitleSuffix } from "./agenda_notes.ts";
import { parseMeetingYaml, tokenize } from "./context.ts";
import { type Db, DbError, num, type Row, type Stmt, str } from "./db.ts";
import { CURRENT_CALENDAR } from "./google.ts";
import { HttpError } from "./http.ts";
import { noteView } from "./personal_notes.ts";
import {
  compareSort,
  dayIn,
  daysBetween,
  dueDay,
  localDay,
  parseIso,
  type Ranked,
  type RankTask,
  rankWithPlan,
  TIERS,
  type Tier,
} from "./ranking.ts";
import { reminderView } from "./reminders.ts";
import { DEFAULTS, type Settings, SettingsError, validate } from "./settings.ts";
import { now } from "./users.ts";

export type { Brief, TaskView };

export const ACTIVE = ["open", "in_progress", "waiting", "suggested_done"];
export const CLOSED = ["completed", "cancelled"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Size of each disjoint text-search stream per ranking window. */
const CANDIDATES = 250;
/** Notes characters the Worker reads when ranking; the index itself covers all of them. */
const RERANK_NOTES = 500;
/** The lowest score for a task where every word appears verbatim. */
const STRICT_FLOOR = 0.6;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

export type Actor = "web" | "bot";

export type LoadedSettings = {
  settings: Settings;
  version: number;
  updated_at: string;
  /** Set when the saved settings could not be read: `settings` are then the defaults. */
  invalid?: string;
};

/**
 * Unknown keys from older versions are dropped. Settings that still fail fall back to the
 * defaults with `invalid` set, so the brief keeps working and the Settings page can warn
 * before anything is saved over them (V-18).
 */
export async function loadSettings(ws: Db): Promise<LoadedSettings> {
  const row = await ws.one("SELECT version, data_json, updated_at FROM settings WHERE id = 1");
  if (!row) return { settings: DEFAULTS, version: 0, updated_at: "" };
  try {
    return {
      settings: validate(JSON.parse(str(row.data_json)), { dropUnknown: true }),
      version: num(row.version),
      updated_at: str(row.updated_at),
    };
  } catch (err) {
    const detail = err instanceof SettingsError ? err.message : "They are not valid JSON.";
    return { settings: DEFAULTS, version: num(row.version), updated_at: str(row.updated_at), invalid: detail };
  }
}

function facts(row: Row): Record<string, unknown> {
  try {
    const f = JSON.parse(str(row.facts_json) || "{}");
    return typeof f === "object" && f ? (f as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const VALID_PRIORITIES = new Set<string>(PRIORITY_LEVELS);
const VALID_SCOPES = new Set<string>(TASK_SCOPES);
const VALID_REPEATS = new Set<string>(REPEAT_RULES);
const MARKER_EVENTS = new Set(["workingLocation", "birthday", "outOfOffice", "focusTime"]);
const UPCOMING_MEETING_DAYS = 4;

function normPriority(raw: unknown): Priority {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return VALID_PRIORITIES.has(s) ? (s as Priority) : "";
}

function normScope(raw: unknown): TaskScope {
  return typeof raw === "string" && raw.trim().toLowerCase() === "personal" ? "personal" : "work";
}

function normRepeat(raw: unknown): RepeatRule {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return VALID_REPEATS.has(s) ? (s as RepeatRule) : "";
}

// Calendar owns RSVP occurrences. Ignore legacy task rules in both the UI and completion
// without rewriting the stored value or changing the source event.
function taskRepeat(row: Row): RepeatRule {
  return str(row.kind) === "rsvp" ? "" : normRepeat(row.repeat_rule);
}

export function nextRecurrenceDate(baseYmd: string, rule: Exclude<RepeatRule, "">, todayYmd: string): string {
  const start = baseYmd >= todayYmd ? baseYmd : todayYmd;
  const [y, m, d] = start.split("-").map(Number);
  const dt = new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, d ?? 1));
  if (rule === "daily") {
    dt.setUTCDate(dt.getUTCDate() + 1);
  } else if (rule === "weekdays") {
    do {
      dt.setUTCDate(dt.getUTCDate() + 1);
    } while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6);
  } else if (rule === "weekly") {
    dt.setUTCDate(dt.getUTCDate() + 7);
  } else if (rule === "monthly") {
    const targetMonth = dt.getUTCMonth() + 1;
    const origDay = dt.getUTCDate();
    dt.setUTCDate(1);
    dt.setUTCMonth(targetMonth);
    const lastDay = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
    dt.setUTCDate(Math.min(origDay, lastDay));
  }
  return dt.toISOString().slice(0, 10);
}

function rankTask(row: Row): RankTask {
  return {
    id: str(row.id),
    title: str(row.title),
    kind: str(row.kind) || "task",
    origin: str(row.origin) || "other",
    impact: str(row.impact) || "none",
    priority: normPriority(row.priority),
    due_date: row.due_date === null ? null : str(row.due_date) || null,
    planned_date: row.planned_date === null ? null : str(row.planned_date) || null,
    waiting_on_me: str(row.waiting_on_me),
    source_id: row.source_id === null ? null : str(row.source_id) || null,
    first_seen: str(row.first_seen),
    last_activity: str(row.last_activity),
    created_at: str(row.created_at),
    facts: facts(row),
  };
}

export function view(row: Row, ranked?: Ranked): TaskView {
  const f = facts(row);
  const notesText = str(row.notes);
  const t: TaskView = {
    id: str(row.id),
    revision: num(row.revision) || 1,
    title: str(row.title),
    project: str(row.project),
    scope: normScope(row.scope),
    repeat_rule: taskRepeat(row),
    kind: str(row.kind) || "task",
    origin: str(row.origin),
    status: str(row.status),
    due_date: row.due_date === null ? null : str(row.due_date) || null,
    planned_date: row.planned_date === null ? null : str(row.planned_date) || null,
    notes: notesText,
    checklist: checklistSummary(notesText),
    link: str(row.link),
    requester: str(row.requester),
    waiting_on_me: str(row.waiting_on_me),
    source_id: row.source_id === null ? null : str(row.source_id) || null,
    personal_title: num(row.user_title) === 1,
    priority: normPriority(row.priority),
    user_priority: num(row.user_priority) === 1,
    source_priority: typeof f.priority === "string" ? f.priority : "",
    source_status: typeof f.status === "string" ? f.status : "",
    flags: Array.isArray(f.flags) ? (f.flags as unknown[]).map(String) : [],
    re_review: Boolean(f.re_review),
    closed_by: str(row.closed_by),
    created_by: str(row.created_by),
    created_at: str(row.created_at),
    updated_at: str(row.updated_at),
    completed_at: row.completed_at === null ? null : str(row.completed_at) || null,
  };
  if (ranked) {
    t.tier = ranked.tier;
    t.reason = ranked.reason;
    t.overdue = ranked.overdue;
  }
  return t;
}

function upcomingMeetings(rows: Row[], today: string, tz: string, at: number): UpcomingMeeting[] {
  const out: UpcomingMeeting[] = [];
  for (const row of rows) {
    let p: Record<string, unknown> = {};
    try {
      p = JSON.parse(str(row.payload_json) || "{}") as Record<string, unknown>;
    } catch {
      continue;
    }
    if (p.status === "cancelled" || p.my_rsvp === "declined") continue;
    if (typeof p.event_type === "string" && MARKER_EVENTS.has(p.event_type)) continue;
    const start = String(p.start || str(row.item_timestamp) || "");
    if (start.length < 10) continue;
    const end = String(p.end || "");
    const allDay = start.length === 10;
    const day = allDay ? start : localDay(start, tz);
    const offset = daysBetween(today, day);
    if (offset < 0 || offset >= UPCOMING_MEETING_DAYS) continue;
    if (!allDay) {
      const startMs = parseIso(start);
      const endMs = end.length > 10 ? parseIso(end) : startMs + 3_600_000;
      // Hide timed meetings that finished more than 15 minutes ago.
      if (!Number.isNaN(endMs) && endMs < at - 15 * 60_000) continue;
    }
    out.push({
      id: str(row.source_key),
      title: String(p.title || "(Untitled Event)"),
      start,
      end,
      day,
      all_day: allDay,
      rsvp: String(p.my_rsvp || ""),
      organizer: String(p.organizer || ""),
      link: String(p.link || ""),
      meet_link: String(p.meet_link || ""),
      has_call: Boolean(p.has_call),
      location: String(p.location || ""),
    });
  }
  out.sort((a, b) => {
    const am = a.all_day ? Date.parse(`${a.day}T00:00:00Z`) : parseIso(a.start);
    const bm = b.all_day ? Date.parse(`${b.day}T00:00:00Z`) : parseIso(b.start);
    const diff = (Number.isFinite(am) ? am : 0) - (Number.isFinite(bm) ? bm : 0);
    return diff || a.title.localeCompare(b.title);
  });
  return out.slice(0, 30);
}

export async function brief(
  ws: Db,
  settings: Settings,
  at = Date.now(),
  closedScope: TaskScope | "all" = "all",
): Promise<Brief> {
  const tz = settings.user.timezone;
  const today = dayIn(at, tz);
  const marks = ACTIVE.map(() => "?").join(", ");
  const fyiCutoff = new Date(at - settings.ranking.fyi_days * 86_400_000).toISOString();
  const closedNoteCutoff = new Date(at - 30 * 86_400_000).toISOString();
  const calFrom = new Date(at - 24 * 3_600_000).toISOString();
  const calUntil = new Date(at + (UPCOMING_MEETING_DAYS + 1) * 86_400_000).toISOString();
  const [active, closed, notes, fyi, calendar, closedNotes, personalNotes, reminders] = await ws.many([
    { sql: `SELECT * FROM tasks WHERE status IN (${marks})`, args: ACTIVE },
    {
      sql:
        closedScope === "all"
          ? "SELECT count(*) AS n FROM tasks WHERE status IN ('completed', 'cancelled') AND julianday(completed_at) >= julianday(?)"
          : `SELECT scope, count(*) AS n FROM tasks
             WHERE status IN ('completed', 'cancelled') AND julianday(completed_at) >= julianday(?) GROUP BY scope`,
      args: [new Date(at - 86_400_000).toISOString()],
    },
    {
      sql: "SELECT id, title, who, due, link FROM notes WHERE closed_at IS NULL AND type = 'waiting' ORDER BY first_seen DESC LIMIT 20",
    },
    {
      sql: `SELECT id, type, title, link, first_seen FROM notes WHERE closed_at IS NULL
            AND (type = 'info' OR (type IN ('announcement', 'learning') AND julianday(first_seen) >= julianday(?)))
            ORDER BY julianday(first_seen) DESC, id LIMIT 100`,
      args: [fyiCutoff],
    },
    {
      // Bound the indexed scan by local date, allowing for offsets before comparing exact instants.
      sql: `SELECT source_key, item_timestamp, payload_json FROM raw_items
            WHERE source_type = 'calendar' AND ${CURRENT_CALENDAR}
              AND item_timestamp >= date(?, '-2 days') AND item_timestamp < date(?, '+2 days')
              AND julianday(item_timestamp) BETWEEN julianday(?) AND julianday(?)
            ORDER BY julianday(item_timestamp), source_key LIMIT 120`,
      args: [calFrom, calUntil, calFrom, calUntil],
    },
    {
      sql: `SELECT id, type, title, who, due, link, closed_at FROM notes
            WHERE closed_at IS NOT NULL AND julianday(closed_at) >= julianday(?)
            ORDER BY julianday(closed_at) DESC, id LIMIT 60`,
      args: [closedNoteCutoff],
    },
    {
      sql: "SELECT * FROM personal_notes ORDER BY pinned DESC, updated_at DESC LIMIT 100",
    },
    {
      sql: "SELECT * FROM reminders WHERE done_at IS NULL ORDER BY remind_at ASC LIMIT 50",
    },
  ]);
  const tiers = Object.fromEntries(TIERS.map((t) => [t, [] as { v: TaskView; r: Ranked }[]])) as Record<
    Tier,
    { v: TaskView; r: Ranked }[]
  >;
  for (const row of active ?? []) {
    const r = rankWithPlan(rankTask(row), settings.ranking, today, tz, at);
    tiers[r.tier].push({ v: view(row, r), r });
  }
  for (const list of Object.values(tiers)) list.sort((a, b) => compareSort(a.r.sort, b.r.sort));
  const out = Object.fromEntries(TIERS.map((t) => [t, tiers[t].map((x) => x.v)])) as Record<Tier, TaskView[]>;
  const top = [...out.now, ...out.today].slice(0, 3);
  return {
    today,
    timezone: tz,
    upcoming_meetings: upcomingMeetings(calendar ?? [], today, tz, at),
    top,
    tiers: out,
    counts: {
      open: (active ?? []).length,
      overdue: Object.values(out)
        .flat()
        .filter((t) => (t.overdue ?? 0) > 0).length,
      closed_today: (closed ?? [])
        .filter((row) => closedScope === "all" || normScope(row.scope) === closedScope)
        .reduce((total, row) => total + num(row.n), 0),
    },
    waiting_on_others: (notes ?? []).map((n) => ({
      id: str(n.id),
      title: str(n.title),
      who: str(n.who),
      due: n.due === null ? null : str(n.due),
      link: str(n.link),
    })),
    notes: Object.fromEntries(
      NOTE_TYPES.map((type) => [
        type,
        (fyi ?? [])
          .filter((n) => str(n.type) === type)
          .map((n) => ({ id: str(n.id), type, title: str(n.title), link: str(n.link), first_seen: str(n.first_seen) })),
      ]),
    ) as Brief["notes"],
    closed_notes: (closedNotes ?? []).map((n) => ({
      id: str(n.id),
      type: str(n.type) as ClosedNoteView["type"],
      title: str(n.title),
      who: str(n.who),
      due: n.due === null ? null : str(n.due),
      link: str(n.link),
      closed_at: str(n.closed_at),
    })),
    personal_notes: (personalNotes ?? []).map(noteView),
    reminders: (reminders ?? []).map(reminderView),
  };
}

/** Marks an info, announcement or learning note, or a promise from someone else, as completed. */
export async function dismissNote(ws: Db, id: string, actor: Actor): Promise<void> {
  const res = await ws.tx([
    { sql: "UPDATE notes SET closed_at = ? WHERE id = ? AND closed_at IS NULL RETURNING id", args: [now(), id] },
  ]);
  if (!res[0]?.length) throw new HttpError(404, "not_found", `Note ${id} was not found or is already completed.`);
  void actor;
}

/** Reopens a previously completed note or waiting-on-others item. */
export async function reopenNote(ws: Db, id: string, actor: Actor): Promise<void> {
  const res = await ws.tx([
    { sql: "UPDATE notes SET closed_at = NULL WHERE id = ? AND closed_at IS NOT NULL RETURNING id", args: [id] },
  ]);
  if (!res[0]?.length) throw new HttpError(404, "not_found", `Note ${id} was not found or is already open.`);
  void actor;
}

export type SearchOpts = {
  q?: string;
  status?: "active" | "closed" | "all";
  scope?: "work" | "personal" | "all" | undefined;
  priority?: string | undefined;
  project?: string | undefined;
  /** Internal context lookup: inclusive closing instants, independent of later activity. */
  closedBetween?: readonly [string, string];
  /** Last activity on or after this date or time (ISO). */
  since?: string | undefined;
  /** Last activity before this date or time (ISO). */
  until?: string | undefined;
  limit?: number;
  /** An opaque cursor from a previous page. */
  cursor?: string | undefined;
};

/** Last activity: the newest of the source's activity, the task's own changes and its closing. */
// Compare instants before taking the maximum: equivalent offset and Z strings sort differently.
// SQLite's scalar max propagates NULL; -1 is outside the supported Julian day range.
const ACTIVITY = `NULLIF(max(
  COALESCE(julianday(t.last_activity), julianday(t.created_at), -1),
  COALESCE(julianday(t.updated_at), -1),
  COALESCE(julianday(t.completed_at), -1)
), -1)`;

function filters(opts: SearchOpts): { where: string[]; args: (string | number)[] } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const status = opts.status ?? "active";
  if (status !== "all") {
    const list = status === "active" ? ACTIVE : CLOSED;
    where.push(`t.status IN (${list.map(() => "?").join(", ")})`);
    args.push(...list);
  }
  if (opts.scope === "work" || opts.scope === "personal") {
    where.push("COALESCE(t.scope, 'work') = ?");
    args.push(opts.scope);
  }
  if (opts.priority && opts.priority !== "all") {
    const p = opts.priority.toLowerCase();
    if (p === "auto") {
      where.push("COALESCE(t.priority, '') = ''");
    } else if (VALID_PRIORITIES.has(p)) {
      where.push("t.priority = ?");
      args.push(p);
    }
  }
  if (opts.project) {
    where.push("lower(t.project) = lower(?)");
    args.push(opts.project);
  }
  if (opts.closedBetween) {
    // Compare instants across UTC offsets; reject impossible calendar dates SQLite would normalize.
    where.push(`t.completed_at GLOB '????-??-??[T ]??:??*'
      AND substr(t.completed_at, 12, 2) < '24'
      AND date(substr(t.completed_at, 1, 10), '+0 days') = substr(t.completed_at, 1, 10)
      AND julianday(t.completed_at) BETWEEN julianday(?) AND julianday(?)`);
    args.push(...opts.closedBetween);
  }
  for (const [key, op] of [
    ["since", ">="],
    ["until", "<"],
  ] as const) {
    const v = opts[key];
    if (v === undefined || v === "") continue;
    if (
      !ISO_TIME.test(v) ||
      Number.isNaN(Date.parse(v)) ||
      (DATE.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v)
    ) {
      throw new HttpError(400, "bad_date", `${key} must be a date (YYYY-MM-DD) or an ISO time.`);
    }
    where.push(`${ACTIVITY} ${op} julianday(?)`);
    args.push(new Date(v).toISOString());
  }
  return { where, args };
}

function offsetOf(cursor: string | undefined): number {
  if (!cursor) return 0;
  const n = Number(cursor);
  if (!Number.isInteger(n) || n < 0 || n > 100_000) throw new HttpError(400, "bad_cursor", "Unknown cursor.");
  return n;
}

/** A swap can erase every matching trigram only if fewer than three letters
 * remain on each side. Add those variants to fuzzy retrieval, never strict FTS. */
function fuzzyTerms(word: string): string[] {
  const terms = trigrams(word);
  const letters = Array.from(word);
  if (letters.length < 4 || letters.length > 6) return terms;
  for (let i = letters.length - 4; i <= 2; i++) {
    if (letters[i] === letters[i + 1]) continue;
    terms.push([...letters.slice(0, i), letters[i + 1], letters[i], ...letters.slice(i + 2)].join(""));
  }
  return terms;
}

/** Rank one stable window. Subtract strict hits from the gram stream in FTS, not just
 * from the current batch: the same task can have very different ranks in the two. */
async function candidates(ws: Db, q: Query, opts: SearchOpts, batch: number) {
  const { where, args } = filters(opts);
  const and = where.length ? ` AND ${where.join(" AND ")}` : "";
  const cols = `t.id, t.title, t.project, substr(t.notes, 1, ${RERANK_NOTES}) AS notes, t.source_id`;
  const long = [...new Set(q.words.filter((w) => w.length >= 3))];
  const stmts: Stmt[] = [];
  const id = q.id ? taskId(q.id) : null;
  const filter = id ? `${and} AND t.id <> ?` : and;
  const params = [...args, ...(id ? [id] : []), batch * CANDIDATES];
  const tail = `, t.id LIMIT ${CANDIDATES + 1} OFFSET ?`;
  if (long.length) {
    const fts = `SELECT ${cols} FROM task_search s JOIN tasks t ON t.rowid = s.rowid
      WHERE task_search MATCH ?${filter} ORDER BY bm25(task_search, 10, 5, 1, 3)${tail}`;
    const strict = long.map((w) => `"${w}"`).join(" AND ");
    const grams = [...new Set(long.flatMap(fuzzyTerms))].map((g) => `"${g}"`).join(" OR ");
    stmts.push({ sql: fts, args: [strict, ...params] }, { sql: fts, args: [`(${grams}) NOT (${strict})`, ...params] });
  } else if (q.words.length) {
    // Words under three letters are below the trigram index; match them as title or project prefixes.
    const like = q.words.map(() => "(t.title LIKE ? OR t.project LIKE ? OR t.title LIKE ?)").join(" AND ");
    stmts.push({
      sql: `SELECT ${cols} FROM tasks t WHERE ${like}${filter} ORDER BY ${ACTIVITY} DESC${tail}`,
      args: [...q.words.flatMap((w) => [`${w}%`, `${w}%`, `% ${w}%`]), ...params],
    });
  }
  if (id && batch === 0) {
    stmts.push({ sql: `SELECT ${cols} FROM tasks t WHERE t.id = ?${and}`, args: [id, ...args] });
  }
  const results = await ws.many(stmts);
  const more = results.some((r) => r.length > CANDIDATES);
  const rows = results.flatMap((r) => r.slice(0, CANDIDATES));
  const strictCount = long.length ? Math.min(results[0]?.length ?? 0, CANDIDATES) : 0;
  const short = { words: q.words.filter((w) => w.length < 3), phrase: "", id: null };
  const shortMemo: Map<string, number>[] = [];
  const memo: Map<string, number>[] = [];
  const ranked = rows
    .map((r, i) => {
      const doc = index({
        id: str(r.id),
        title: str(r.title),
        project: str(r.project),
        notes: str(r.notes),
        source_id: str(r.source_id),
      });
      let s = score(q, doc, memo);
      // FTS proves the long terms even deep in notes, but cannot verify short terms.
      if (i < strictCount && (s > 0 || !short.words.length || score(short, doc, shortMemo) > 0)) {
        s = Math.max(s, STRICT_FLOOR);
      }
      return { id: str(r.id), i, s };
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i);

  return { ranked, more };
}

/** Keep numeric cursors in the first window. Later cursors name a window and a
 * position in its ranked hits, independent of the requested page size. Ranking
 * is local to each window; sparse queries may scan extra windows to distinguish
 * a real next result from gram candidates that fail scoring. */
async function textPage(ws: Db, q: Query, opts: SearchOpts, limit: number) {
  const token = opts.cursor?.match(/^([1-9]\d{0,12}):(\d{1,3})$/);
  let batch = Number(token?.[1] ?? 0);
  let offset = offsetOf(token ? token[2] : opts.cursor);
  if (offset >= 2 * CANDIDATES + (batch === 0 ? 1 : 0)) throw new HttpError(400, "bad_cursor", "Unknown cursor.");
  const page: string[] = [];
  while (true) {
    const { ranked, more } = await candidates(ws, q, opts, batch);
    const end = offset + limit - page.length;
    page.push(...ranked.slice(offset, end).map((hit) => hit.id));
    if (end < ranked.length) return { page, next: batch ? `${batch}:${end}` : String(end) };
    if (!more) return { page, next: null };
    batch++;
    offset = 0;
  }
}

/** "t12" back to the stored form "T-012". */
function taskId(key: string): string {
  return `T-${key.slice(1).padStart(3, "0")}`;
}

export async function search(
  ws: Db,
  settings: Settings,
  opts: SearchOpts,
): Promise<{ tasks: TaskView[]; next_cursor: string | null }> {
  // SQL limits, ranked slices, and the next cursor must use the same integer page size.
  const bounded = Math.min(Math.max(opts.limit ?? 200, 1), 500);
  const limit = Number.isFinite(bounded) ? Math.trunc(bounded) : 200;
  const q = parse((opts.q ?? "").slice(0, 200));
  let rows: Row[];
  let next: string | null;
  if (q.words.length || q.id) {
    const result = await textPage(ws, q, opts, limit);
    const page = result.page;
    next = result.next;
    if (!page.length) return { tasks: [], next_cursor: null };
    // A context match may have reopened between candidate selection and this full-row read.
    const window = opts.closedBetween ? filters(opts) : null;
    const full = await ws.all(
      `SELECT * FROM tasks t WHERE t.id IN (${page.map(() => "?").join(", ")})${window ? ` AND ${window.where.join(" AND ")}` : ""}`,
      window ? [...page, ...window.args] : page,
    );
    const byId = new Map(full.map((r) => [str(r.id), r]));
    rows = page.map((id) => byId.get(id)).filter((r): r is Row => r !== undefined);
  } else {
    const offset = offsetOf(opts.cursor);
    const { where, args } = filters(opts);
    rows = await ws.all(
      `SELECT t.* FROM tasks t ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY ${ACTIVITY} DESC, t.id LIMIT ${limit + 1} OFFSET ${offset}`,
      args,
    );
    next = rows.length > limit ? String(offset + limit) : null;
    rows = rows.slice(0, limit);
  }
  const tz = settings.user.timezone;
  const today = dayIn(Date.now(), tz);
  return {
    tasks: rows.map((row) =>
      ACTIVE.includes(str(row.status))
        ? view(row, rankWithPlan(rankTask(row), settings.ranking, today, tz))
        : view(row),
    ),
    next_cursor: next,
  };
}

function sourceLink(key: string, row: Row | undefined, payload: Record<string, unknown>): string {
  for (const k of ["url", "link", "html_url"]) if (typeof payload[k] === "string") return payload[k] as string;
  if (key.startsWith("gmail:")) return `https://mail.google.com/mail/u/0/#all/${key.slice(6)}`;
  if (key.startsWith("transcript:")) return `https://docs.google.com/document/d/${key.slice(11)}`;
  if (key.startsWith("chat:")) {
    const parts = key.slice(5).split("/");
    const thread = str(row?.thread_id).split("/").pop() ?? "";
    const room = str(row?.container).includes("DIRECT_MESSAGE") ? "dm" : "room";
    return `https://chat.google.com/${room}/${parts[1] ?? ""}${thread ? `/${thread}` : ""}`;
  }
  return "";
}

const MATCH_STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "have",
  "will",
  "please",
  "about",
  "into",
  "your",
  "our",
  "can",
  "you",
  "need",
  "should",
  "would",
  "could",
  "to",
  "in",
  "on",
  "at",
  "by",
  "of",
  "or",
  "is",
  "be",
  "as",
  "an",
]);

function meaningfulTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const tok of tokenize(text)) {
    if (tok.length >= 2 && !MATCH_STOP.has(tok)) out.add(tok);
  }
  return out;
}

function speakerFromQuote(quote: string): string {
  const m = /^([^:\r\n]{1,60}):\s+\S/.exec(quote.trim());
  return m?.[1]?.trim() ?? "";
}

function normMatchText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

function overlapCount(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const tok of a) if (b.has(tok)) n++;
  return n;
}

function matchMeetingActionItem(
  taskRow: Row,
  items: readonly { task: string; requester: string; due: string; quote: string }[],
): { task: string; requester: string; due: string; quote: string } | null {
  if (!items.length) return null;
  const taskTitle = str(taskRow.title).trim();
  const taskRequester = str(taskRow.requester).trim();
  const taskDueQuote = str(taskRow.due_quote).trim();
  const normTitle = normMatchText(taskTitle);
  const normDue = normMatchText(taskDueQuote);
  const titleTokens = meaningfulTokens(taskTitle);
  const reqTokens = meaningfulTokens(taskRequester);
  const dueTokens = meaningfulTokens(taskDueQuote);

  const eligible: { item: (typeof items)[number]; score: number }[] = [];
  for (const item of items) {
    const normItemTask = normMatchText(item.task);
    const normQuote = normMatchText(item.quote);

    let dueScore = 0;
    if (
      normQuote &&
      (dueTokens.size >= 2 || normDue.length >= 12) &&
      (normQuote.includes(normDue) || normDue.includes(normQuote))
    ) {
      dueScore = 10;
    } else if (dueTokens.size >= 2 && normQuote) {
      const quoteTokens = meaningfulTokens(item.quote);
      const dueHits = overlapCount(dueTokens, quoteTokens);
      if (dueHits >= 2 && dueHits / dueTokens.size >= 0.5) dueScore = 4 + dueHits;
    }

    const itemTaskTokens = meaningfulTokens(item.task);
    const itemAllTokens = meaningfulTokens(`${item.task} ${item.quote}`);
    const taskHits = overlapCount(titleTokens, itemTaskTokens);
    const allHits = overlapCount(titleTokens, itemAllTokens);
    const exactTitle = Boolean(normTitle && normItemTask && normTitle === normItemTask);
    const minTitleLen = Math.min(titleTokens.size, itemTaskTokens.size);
    const titleRatio = minTitleLen > 0 ? taskHits / minTitleLen : 0;
    const quoteRatio = titleTokens.size > 0 ? allHits / titleTokens.size : 0;

    const clearTitleMatch =
      exactTitle || taskHits >= 2 || (allHits >= 2 && quoteRatio >= 0.4) || (titleTokens.size === 1 && taskHits === 1);

    if (!dueScore && !clearTitleMatch) continue;

    const itemWhoTokens = meaningfulTokens(`${item.requester} ${speakerFromQuote(item.quote)}`);
    const reqBonus = reqTokens.size > 0 && overlapCount(reqTokens, itemWhoTokens) > 0 ? 1.5 : 0;
    const shortDueBonus = !dueScore && normDue.length >= 4 && normQuote.includes(normDue) ? 1 : 0;
    const titleScore = (exactTitle ? 10 : 0) + taskHits * 2 + (allHits - taskHits) + titleRatio * 2;
    eligible.push({ item, score: dueScore + titleScore + reqBonus + shortDueBonus });
  }

  if (!eligible.length) return null;
  eligible.sort((a, b) => b.score - a.score);
  const best = eligible[0];
  if (!best) return null;
  if (eligible[1] && eligible[1].score === best.score) return null;
  return best.item;
}

function parseStoredEvidence(raw: unknown): Evidence[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: Evidence[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const source = typeof rec.source === "string" ? rec.source.trim() : "";
    if (!source) continue;
    const fallbackType = source.startsWith("transcript:") ? "meeting" : (source.split(":")[0] ?? "");
    const type = typeof rec.type === "string" && rec.type.trim() ? rec.type.trim() : fallbackType;
    const when = typeof rec.when === "string" ? rec.when.trim() : "";
    const title =
      typeof rec.where === "string" ? rec.where.trim() : typeof rec.title === "string" ? rec.title.trim() : "";
    const who = typeof rec.who === "string" ? rec.who.trim() : "";
    const rawQuote = typeof rec.quote === "string" ? rec.quote : typeof rec.excerpt === "string" ? rec.excerpt : "";
    const excerpt = rawQuote.replace(/\s+/g, " ").trim();
    const why = typeof rec.why === "string" ? rec.why.replace(/\s+/g, " ").trim() : "";
    const link = typeof rec.link === "string" && rec.link.trim() ? rec.link.trim() : sourceLink(source, undefined, {});
    const calendarSeriesId = typeof rec.calendar_series_id === "string" ? rec.calendar_series_id.trim() : "";
    out.push({
      source,
      type,
      when,
      title,
      who,
      excerpt,
      link,
      ...(why ? { why } : {}),
      ...(calendarSeriesId ? { calendar_series_id: calendarSeriesId } : {}),
    });
  }
  return out;
}

function transcriptEvidence(key: string, taskRow: Row, tRow: Row | undefined): Evidence {
  const fileId = key.slice(11);
  const link = sourceLink(key, undefined, {});
  const taskRequester = str(taskRow.requester).trim();
  if (!tRow) {
    return { source: key, type: "meeting", when: "", title: "", who: taskRequester, excerpt: "", link };
  }
  const rawTitle = str(tRow.title);
  const modifiedTime = str(tRow.modified_time);
  const parsed = parseMeetingYaml(fileId, rawTitle, modifiedTime, str(tRow.extracted_yaml));
  const title = stripMeetingTitleSuffix(parsed.title) || parsed.title || stripMeetingTitleSuffix(rawTitle) || rawTitle;
  const when = parsed.date || modifiedTime;
  const matched = matchMeetingActionItem(taskRow, parsed.my_action_items);
  const who = matched ? matched.requester || speakerFromQuote(matched.quote) || taskRequester : taskRequester;
  const rawExcerpt = matched ? matched.quote || matched.task || parsed.summary : parsed.summary;
  return {
    source: key,
    type: "meeting",
    when,
    title,
    who,
    excerpt: rawExcerpt.replace(/\s+/g, " ").trim().slice(0, 300),
    link: parsed.link || link,
  };
}

export async function detail(ws: Db, settings: Settings, id: string) {
  const [rows, history] = await ws.many([
    { sql: "SELECT * FROM tasks WHERE id = ?", args: [id] },
    {
      sql: "SELECT at, actor, action, changes_json FROM task_history WHERE task_id = ? ORDER BY id DESC LIMIT 50",
      args: [id],
    },
  ]);
  const row = rows?.[0];
  if (!row) throw new HttpError(404, "not_found", `Task ${id} was not found.`);
  let sources: string[] = [];
  try {
    sources = [...new Set((JSON.parse(str(row.sources_json) || "[]") as unknown[]).map(String).filter(Boolean))].slice(
      0,
      12,
    );
  } catch {
    sources = [];
  }

  const storedBySource = new Map<string, Evidence[]>();
  for (const item of parseStoredEvidence(row.evidence_json)) {
    const list = storedBySource.get(item.source);
    if (list) list.push(item);
    else storedBySource.set(item.source, [item]);
  }

  const uncovered = sources.filter((key) => !storedBySource.has(key));
  const uncoveredRawKeys = uncovered.filter((key) => !key.startsWith("transcript:"));
  const uncoveredTranscriptIds = [
    ...new Set(
      uncovered
        .filter((key) => key.startsWith("transcript:"))
        .map((key) => key.slice(11))
        .filter(Boolean),
    ),
  ];

  const fallbackStmts: Stmt[] = [];
  const rawStmtIdx = uncoveredRawKeys.length ? fallbackStmts.length : -1;
  if (uncoveredRawKeys.length) {
    fallbackStmts.push({
      sql: `SELECT source_key, source_type, container, thread_id, item_timestamp, payload_json FROM raw_items WHERE source_key IN (${uncoveredRawKeys.map(() => "?").join(", ")})`,
      args: uncoveredRawKeys,
    });
  }
  const transcriptStmtIdx = uncoveredTranscriptIds.length ? fallbackStmts.length : -1;
  if (uncoveredTranscriptIds.length) {
    fallbackStmts.push({
      sql: `SELECT file_id, title, modified_time, extracted_yaml FROM transcripts WHERE file_id IN (${uncoveredTranscriptIds.map(() => "?").join(", ")})`,
      args: uncoveredTranscriptIds,
    });
  }

  const fallbackResults = fallbackStmts.length ? await ws.many(fallbackStmts) : [];
  const rawByKey = new Map(
    (rawStmtIdx >= 0 ? (fallbackResults[rawStmtIdx] ?? []) : []).map((r) => [str(r.source_key), r]),
  );
  const transcriptById = new Map(
    (transcriptStmtIdx >= 0 ? (fallbackResults[transcriptStmtIdx] ?? []) : []).map((r) => [str(r.file_id), r]),
  );

  const evidence: Evidence[] = [];
  const emittedStored = new Set<string>();
  for (const key of sources) {
    const stored = storedBySource.get(key);
    if (stored) {
      evidence.push(...stored);
      emittedStored.add(key);
      continue;
    }
    if (key.startsWith("transcript:")) {
      evidence.push(transcriptEvidence(key, row, transcriptById.get(key.slice(11))));
      continue;
    }
    const r = rawByKey.get(key);
    let p: Record<string, unknown> = {};
    try {
      p = r ? (JSON.parse(str(r.payload_json)) as Record<string, unknown>) : {};
    } catch {
      p = {};
    }
    const text = String(p.text ?? p.body ?? p.description ?? "");
    evidence.push({
      source: key,
      type: r ? str(r.source_type) : (key.split(":")[0] ?? ""),
      when: r ? str(r.item_timestamp) : "",
      title: String(p.title ?? p.subject ?? p.summary ?? str(r?.container) ?? ""),
      who: String(p.sender ?? p.from ?? p.author ?? p.organizer ?? ""),
      excerpt: text.replace(/\s+/g, " ").slice(0, 300),
      link: sourceLink(key, r, p),
    });
  }
  for (const [source, items] of storedBySource) {
    if (!emittedStored.has(source)) evidence.push(...items);
  }

  const tz = settings.user.timezone;
  const active = ACTIVE.includes(str(row.status));
  return {
    task: active ? view(row, rankWithPlan(rankTask(row), settings.ranking, dayIn(Date.now(), tz), tz)) : view(row),
    evidence,
    history: (history ?? []).map((h) => ({
      at: str(h.at),
      actor: str(h.actor),
      action: str(h.action),
      changes: JSON.parse(str(h.changes_json) || "{}") as Record<string, unknown>,
    })),
  };
}

function checkDate(v: unknown, field: string): string | null {
  if (v === null) return null;
  if (typeof v !== "string" || !DATE.test(v))
    throw new HttpError(422, "invalid", `${field} must be a date as YYYY-MM-DD, or null.`);
  const parsed = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== v)
    throw new HttpError(422, "invalid", `${field} must be a valid calendar date (YYYY-MM-DD), or null.`);
  return v;
}

function checkText(v: unknown, field: string, max: number, required = false): string {
  if (typeof v !== "string") throw new HttpError(422, "invalid", `${field} must be text.`);
  const value = field === "notes" || field === "append_notes" ? v.trim() : v.replace(/\s+/g, " ").trim();
  if (required && !value) throw new HttpError(422, "invalid", `${field} cannot be empty.`);
  if (value.length > max) throw new HttpError(422, "invalid", `${field} is longer than ${max} characters.`);
  return value;
}

function checkPriority(v: unknown): Priority {
  if (v === null || v === "") return "";
  if (typeof v !== "string")
    throw new HttpError(422, "invalid", "priority must be urgent, high, medium, low, or empty for auto.");
  const p = v.trim().toLowerCase();
  if (p === "") return "";
  if (!VALID_PRIORITIES.has(p))
    throw new HttpError(422, "invalid", "priority must be urgent, high, medium, low, or empty for auto.");
  return p as Priority;
}

function checkScope(v: unknown): TaskScope {
  if (v === undefined || v === null || v === "") return "work";
  if (typeof v !== "string") throw new HttpError(422, "invalid", "scope must be work or personal.");
  const s = v.trim().toLowerCase();
  if (!VALID_SCOPES.has(s)) throw new HttpError(422, "invalid", "scope must be work or personal.");
  return s as TaskScope;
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

function checkChecklistInput(v: unknown, field: string): string[] {
  if (!Array.isArray(v)) throw new HttpError(422, "invalid", `${field} must be a list of strings.`);
  return v.map((x) => {
    if (typeof x !== "string") throw new HttpError(422, "invalid", `${field} items must be text.`);
    return x.trim();
  });
}

function checkChecklistToggles(v: unknown, notes: string): { item: number; checked?: boolean }[] {
  if (!Array.isArray(v)) throw new HttpError(422, "invalid", "toggle_checklist_items must be a list.");
  const items = parseChecklist(notes);
  return v.map((entry) => {
    if (!entry || typeof entry !== "object") throw new HttpError(422, "invalid", "Invalid toggle entry.");
    const rec = entry as Record<string, unknown>;
    let item: number;
    if (typeof rec.item === "number") {
      if (!Number.isInteger(rec.item) || rec.item < 0 || rec.item >= items.length)
        throw new HttpError(422, "invalid", "Checklist index must be a valid zero-based integer in range.");
      item = rec.item;
    } else {
      if (typeof rec.item !== "string" || !rec.item.trim())
        throw new HttpError(422, "invalid", "Each toggle entry needs an item index or non-empty text.");
      const needle = rec.item.trim().toLowerCase();
      const exact = items.filter((i) => i.text.toLowerCase() === needle);
      const matches = exact.length ? exact : items.filter((i) => i.text.toLowerCase().includes(needle));
      if (!matches[0]) throw new HttpError(422, "invalid", "Checklist item not found.");
      if (matches.length > 1) throw new HttpError(422, "invalid", "Ambiguous checklist item. Use a zero-based index.");
      item = matches[0].index;
    }
    const checked = rec.checked;
    if (checked !== undefined && typeof checked !== "boolean")
      throw new HttpError(422, "invalid", "checked must be true or false.");
    return checked === undefined ? { item } : { item, checked };
  });
}

export type AddInput = {
  title: unknown;
  planned_date?: unknown;
  due_date?: unknown;
  notes?: unknown;
  checklist_items?: unknown;
  project?: unknown;
  scope?: unknown;
  repeat_rule?: unknown;
  priority?: unknown;
  op_id?: unknown;
};

export async function addTask(ws: Db, input: AddInput, actor: Actor, onCreate?: Stmt): Promise<TaskView> {
  const title = checkText(input.title, "title", 300, true);
  const planned = input.planned_date === undefined ? null : checkDate(input.planned_date, "planned_date");
  const due = input.due_date === undefined ? null : checkDate(input.due_date, "due_date");
  let notes = input.notes === undefined ? "" : checkText(input.notes, "notes", 4000);
  if (input.checklist_items !== undefined) {
    notes = addChecklistItems(notes, checkChecklistInput(input.checklist_items, "checklist_items"));
    if (notes.length > 4000) throw new HttpError(422, "invalid", "notes is longer than 4000 characters.");
  }
  const scope = checkScope(input.scope);
  const repeatRule = checkRepeat(input.repeat_rule);
  const defaultProject = scope === "personal" ? "Personal" : "General";
  const project =
    input.project === undefined ? defaultProject : checkText(input.project, "project", 80) || defaultProject;
  const priority = input.priority === undefined ? "" : checkPriority(input.priority);
  const userPriority = priority ? 1 : 0;
  const opId = input.op_id === undefined ? "" : checkText(input.op_id, "op_id", 100);
  if (opId) {
    const seen = await ws.one("SELECT t.* FROM operations o JOIN tasks t ON t.id = o.task_id WHERE o.op_id = ?", [
      opId,
    ]);
    if (seen) return view(seen);
  }
  const facts = due ? JSON.stringify({ my_due: true }) : "{}";
  // The next T-number, never below an existing ID. The guard retries if another writer took it.
  for (let attempt = 0; attempt < 4; attempt++) {
    const seqRow = await ws.one(
      "SELECT MAX(COALESCE((SELECT CAST(value AS INTEGER) FROM sync_state WHERE key = 'next_task_seq'), 1), " +
        "COALESCE((SELECT MAX(CAST(substr(id, 3) AS INTEGER)) FROM tasks WHERE id LIKE 'T-%'), 0) + 1) AS seq",
    );
    const seq = num(seqRow?.seq) || 1;
    const id = `T-${String(seq).padStart(3, "0")}`;
    const at = now();
    const stmts: Stmt[] = [
      ...(onCreate ? [onCreate] : []),
      {
        sql: `INSERT INTO tasks (id, title, project, scope, repeat_rule, origin, category, status, priority, user_priority, due_date, notes, created_at,
               updated_at, kind, first_seen, last_activity, user_title, facts_json, planned_date, revision, created_by)
              VALUES (?, ?, ?, ?, ?, 'other', 'action', 'open', ?, ?, ?, ?, ?, ?, 'task', ?, ?, 1, ?, ?, 1, ?)`,
        args: [
          id,
          title,
          project,
          scope,
          repeatRule,
          priority,
          userPriority,
          due,
          notes,
          at,
          at,
          at,
          at,
          facts,
          planned,
          actor,
        ],
      },
      {
        sql: `INSERT INTO sync_state(key, value) VALUES ('next_task_seq', ?)
              ON CONFLICT(key) DO UPDATE SET value = CAST(MAX(CAST(sync_state.value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)`,
        args: [String(seq + 1)],
      },
      {
        sql: "INSERT INTO task_history(task_id, at, actor, action, changes_json) VALUES (?, ?, ?, 'add', ?)",
        args: [id, at, actor, JSON.stringify({ title })],
      },
      ...(opId ? [{ sql: "INSERT INTO operations(op_id, task_id, at) VALUES (?, ?, ?)", args: [opId, id, at] }] : []),
      { sql: "SELECT * FROM tasks WHERE id = ?", args: [id] },
    ];
    try {
      const res = await ws.tx(stmts, { sql: "NOT EXISTS (SELECT 1 FROM tasks WHERE id = ?)", args: [id] });
      const row = res[res.length - 1]?.[0];
      if (!row) throw new HttpError(500, "internal", "The task could not be read back.");
      return view(row);
    } catch (err) {
      if (err instanceof DbError) {
        if (opId) {
          const seen = await ws.one("SELECT t.* FROM operations o JOIN tasks t ON t.id = o.task_id WHERE o.op_id = ?", [
            opId,
          ]);
          if (seen) return view(seen);
        }
        if (err.guard) continue;
      }
      throw err;
    }
  }
  throw new HttpError(503, "busy", "Could not pick a task ID. Try again.");
}

export type EditInput = {
  revision: unknown;
  title?: unknown;
  planned_date?: unknown;
  due_date?: unknown;
  notes?: unknown;
  append_notes?: unknown;
  add_checklist_items?: unknown;
  toggle_checklist_items?: unknown;
  project?: unknown;
  scope?: unknown;
  repeat_rule?: unknown;
  priority?: unknown;
};

async function current(ws: Db, id: string): Promise<Row> {
  const row = await ws.one("SELECT * FROM tasks WHERE id = ?", [id]);
  if (!row) throw new HttpError(404, "not_found", `Task ${id} was not found.`);
  return row;
}

function taskWrites(
  id: string,
  sets: string[],
  args: (string | number | null)[],
  actor: Actor,
  action: string,
  changes: Record<string, unknown>,
): Stmt[] {
  const at = now();
  return [
    {
      sql: `UPDATE tasks SET ${[...sets, "revision = revision + 1", "updated_at = ?"].join(", ")} WHERE id = ?`,
      args: [...args, at, id],
    },
    {
      sql: "INSERT INTO task_history(task_id, at, actor, action, changes_json) VALUES (?, ?, ?, ?, ?)",
      args: [id, at, actor, action, JSON.stringify(changes)],
    },
  ];
}

async function guarded(ws: Db, id: string, revision: unknown, writes: Stmt[]): Promise<TaskView> {
  if (typeof revision !== "number" || !Number.isInteger(revision))
    throw new HttpError(422, "invalid", "revision is required: send the revision you last read.");
  try {
    const res = await ws.tx([...writes, { sql: "SELECT * FROM tasks WHERE id = ?", args: [id] }], {
      sql: "(SELECT revision FROM tasks WHERE id = ?) = ?",
      args: [id, revision],
    });
    const row = res[writes.length]?.[0];
    if (!row) throw new HttpError(404, "not_found", `Task ${id} was not found.`);
    return view(row);
  } catch (err) {
    if (err instanceof DbError && err.guard) {
      const latest = await current(ws, id);
      throw new HttpError(409, "conflict", "This task changed since you read it. Here are the latest values.", {
        task: view(latest),
      });
    }
    throw err;
  }
}

export async function editTask(ws: Db, id: string, input: EditInput, actor: Actor): Promise<TaskView> {
  const sets: string[] = [];
  const args: (string | number | null)[] = [];
  const changes: Record<string, unknown> = {};
  const row = await current(ws, id);
  if (input.title !== undefined) {
    const title = checkText(input.title, "title", 300, true);
    sets.push("title = ?", "user_title = 1");
    args.push(title);
    changes.title = title;
  }
  if (input.planned_date !== undefined) {
    const planned = checkDate(input.planned_date, "planned_date");
    sets.push("planned_date = ?");
    args.push(planned);
    changes.planned_date = planned;
  }
  const factPairs: string[] = [];
  if (input.due_date !== undefined) {
    if (str(row.kind) === "rsvp")
      throw new HttpError(422, "invalid", "An invite's date comes from the calendar. Plan it instead.");
    const due = checkDate(input.due_date, "due_date");
    sets.push("due_date = ?", "due_quote = ''");
    args.push(due);
    factPairs.push("'$.my_due', json('true')");
    changes.due_date = due;
  }
  let nextNotes = str(row.notes);
  let notesChanged = false;
  if (input.notes !== undefined) {
    nextNotes = checkText(input.notes, "notes", 4000);
    notesChanged = true;
  }
  if (input.append_notes !== undefined) {
    nextNotes = appendText(nextNotes, checkText(input.append_notes, "append_notes", 4000));
    notesChanged = true;
  }
  if (input.add_checklist_items !== undefined) {
    nextNotes = addChecklistItems(nextNotes, checkChecklistInput(input.add_checklist_items, "add_checklist_items"));
    notesChanged = true;
  }
  if (input.toggle_checklist_items !== undefined) {
    const res = toggleChecklistItems(nextNotes, checkChecklistToggles(input.toggle_checklist_items, nextNotes));
    if (res.changed) nextNotes = res.body;
    notesChanged = nextNotes !== str(row.notes);
  }
  if (notesChanged) {
    if (nextNotes.length > 4000) throw new HttpError(422, "invalid", "notes is longer than 4000 characters.");
    sets.push("notes = ?");
    args.push(nextNotes);
    changes.notes = nextNotes.length > 80 ? `${nextNotes.slice(0, 80)}…` : nextNotes;
  }
  if (input.project !== undefined) {
    const project = checkText(input.project, "project", 80) || "General";
    sets.push("project = ?");
    args.push(project);
    factPairs.push("'$.user_project', 1");
    changes.project = project;
  }
  if (factPairs.length) {
    sets.push(`facts_json = json_set(COALESCE(NULLIF(facts_json, ''), '{}'), ${factPairs.join(", ")})`);
  }
  if (input.scope !== undefined) {
    const scope = checkScope(input.scope);
    sets.push("scope = ?");
    args.push(scope);
    changes.scope = scope;
  }
  if (input.repeat_rule !== undefined) {
    const repeatRule = checkRepeat(input.repeat_rule);
    if (repeatRule && str(row.kind) === "rsvp")
      throw new HttpError(422, "invalid", "An invite's recurrence comes from the calendar. Plan it instead.");
    sets.push("repeat_rule = ?");
    args.push(repeatRule);
    changes.repeat_rule = repeatRule || null;
  }
  if (input.priority !== undefined) {
    const priority = checkPriority(input.priority);
    sets.push("priority = ?", "user_priority = ?");
    args.push(priority, priority ? 1 : 0);
    changes.priority = priority || null;
  }
  if (!sets.length && input.toggle_checklist_items !== undefined) return guarded(ws, id, input.revision, []);
  if (!sets.length)
    throw new HttpError(
      422,
      "invalid",
      "Nothing to change: send title, planned_date, due_date, notes, append_notes, checklist updates, project, scope, repeat_rule or priority.",
    );
  return guarded(ws, id, input.revision, taskWrites(id, sets, args, actor, "edit", changes));
}

export async function setStatus(
  ws: Db,
  id: string,
  revision: unknown,
  action: "complete" | "drop" | "reopen",
  actor: Actor,
  outcome?: unknown,
  tz = "UTC",
): Promise<TaskView> {
  if (typeof revision !== "number" || !Number.isInteger(revision))
    throw new HttpError(422, "invalid", "revision is required: send the revision you last read.");
  const row = await current(ws, id);
  if ((num(row.revision) || 1) !== revision) {
    throw new HttpError(409, "conflict", "This task changed since you read it. Here are the latest values.", {
      task: view(row),
    });
  }
  return guarded(ws, id, revision, taskStatusWrites(row, action, actor, outcome, tz));
}

/** Append these writes to a larger operation only under a guard for the observed task revision. */
export function taskStatusWrites(
  row: Row,
  action: "complete" | "drop" | "reopen",
  actor: Actor,
  outcome: unknown,
  tz: string,
): Stmt[] {
  const id = str(row.id);
  const status = str(row.status);
  if (action === "reopen") {
    if (!CLOSED.includes(status)) throw new HttpError(422, "invalid", `Task ${id} is not closed.`);
    return taskWrites(
      id,
      ["status = 'open'", "completed_at = NULL", "closed_by = ''", "closed_token = ''"],
      [],
      actor,
      "reopen",
      {},
    );
  }
  if (CLOSED.includes(status)) throw new HttpError(422, "invalid", `Task ${id} is already closed.`);
  const note = outcome === undefined ? "" : checkText(outcome, "outcome", 300);

  // Completing a recurring task advances its date(s), resets status to open, and resets checklist items.
  const repeat = taskRepeat(row);
  if (action === "complete" && repeat) {
    const today = dayIn(Date.now(), tz);
    const curDue = row.due_date === null ? null : dueDay(str(row.due_date), tz) || null;
    const curPlan = row.planned_date === null ? null : str(row.planned_date).slice(0, 10) || null;
    const nextDue = curDue ? nextRecurrenceDate(curDue, repeat, today) : null;
    const nextPlan = curPlan
      ? nextRecurrenceDate(curPlan, repeat, today)
      : curDue
        ? null
        : nextRecurrenceDate(today, repeat, today);
    const resetNotes = resetChecklist(str(row.notes));
    const sets = ["status = 'open'", "due_date = ?", "planned_date = ?", "notes = ?", "last_activity = ?"];
    const args: (string | number | null)[] = [nextDue, nextPlan, resetNotes, now()];
    if (note) {
      sets.push("outcome = ?");
      args.push(note);
    }
    return taskWrites(id, sets, args, actor, "complete_recurring", {
      repeat_rule: repeat,
      next_due: nextDue,
      next_planned: nextPlan,
      ...(note ? { outcome: note } : {}),
    });
  }

  return taskWrites(
    id,
    [
      "status = ?",
      "completed_at = ?",
      "closed_by = 'me'",
      "closed_token = COALESCE(json_extract(facts_json, '$.token'), '')",
      "outcome = CASE WHEN ? <> '' THEN ? ELSE outcome END",
    ],
    [action === "complete" ? "completed" : "cancelled", now(), note, note],
    actor,
    action,
    note ? { outcome: note } : {},
  );
}

const PRIORITY_RANK: Record<string, number> = { low: 1, "": 2, medium: 2, high: 3, urgent: 4 };

export async function bulkReschedule(
  ws: Db,
  settings: Settings,
  input: {
    to_date: unknown;
    ids?: unknown;
    scope?: unknown;
    max_priority?: unknown;
    include_due?: unknown;
  },
  actor: Actor,
): Promise<{ moved: TaskView[]; count: number; to_date: string }> {
  const toDate = checkDate(input.to_date, "to_date");
  if (!toDate) throw new HttpError(422, "invalid", "to_date must be a valid YYYY-MM-DD date.");
  const { scope: rawScope = "all", max_priority: rawPriority = "medium", include_due: includeDue = false } = input;
  const scope = typeof rawScope === "string" ? rawScope.trim().toLowerCase() : "";
  const maxPriority = typeof rawPriority === "string" ? rawPriority.trim().toLowerCase() : "";
  if (scope !== "all" && !VALID_SCOPES.has(scope))
    throw new HttpError(422, "invalid", "scope must be all, work, or personal.");
  if (!VALID_PRIORITIES.has(maxPriority))
    throw new HttpError(422, "invalid", "max_priority must be low, medium, high, or urgent.");
  if (typeof includeDue !== "boolean") throw new HttpError(422, "invalid", "include_due must be a boolean.");

  const b = await brief(ws, settings);
  let pool = Object.values(b.tiers).flat();

  if (input.ids !== undefined) {
    if (!Array.isArray(input.ids)) throw new HttpError(422, "invalid", "ids must be a list of task IDs.");
    if (!input.ids.length) return { moved: [], count: 0, to_date: toDate };
    const idSet = new Set(input.ids.map((x) => String(x).toUpperCase()));
    pool = pool.filter((t) => idSet.has(t.id));
  } else {
    const maxRank = PRIORITY_RANK[maxPriority] ?? 2;
    pool = pool.filter((t) => {
      if (scope === "work" && t.scope !== "work") return false;
      if (scope === "personal" && t.scope !== "personal") return false;
      if (t.tier !== "today" && t.tier !== "now") return false;
      if ((PRIORITY_RANK[t.priority] ?? 2) > maxRank) return false;
      if (!includeDue && t.due_date && dueDay(t.due_date, settings.user.timezone) < toDate) return false;
      return true;
    });
  }

  if (!pool.length) return { moved: [], count: 0, to_date: toDate };
  const at = now();
  const stmts: Stmt[] = [];
  for (const t of pool) {
    stmts.push({
      sql: `UPDATE tasks SET planned_date = ?, revision = revision + 1, updated_at = ?
            WHERE id = ? AND revision = ? AND status = ? AND planned_date IS ? AND planned_date IS NOT ?
            RETURNING *`,
      args: [toDate, at, t.id, t.revision, t.status, t.planned_date, toDate],
    });
    // Keep adjacent: changes() reflects only the preceding guarded update.
    stmts.push({
      sql: `INSERT INTO task_history(task_id, at, actor, action, changes_json)
            SELECT ?, ?, ?, 'reschedule', ? WHERE changes() = 1`,
      args: [t.id, at, actor, JSON.stringify({ planned_date: toDate })],
    });
  }
  const moved = (await ws.tx(stmts)).flat().map((row) => view(row));
  return { moved, count: moved.length, to_date: toDate };
}

export function pickSettingsUpdate(input: unknown): Settings {
  return validate(input);
}
