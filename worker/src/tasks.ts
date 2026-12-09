// Task operations shared by the website and MCP. Every call is scoped to one workspace database.

import { type Brief, type Evidence, NOTE_TYPES, type TaskView } from "../../shared/types.ts";
import { type Db, DbError, num, type Row, type Stmt, str } from "./db.ts";
import { HttpError } from "./http.ts";
import { compareSort, dayIn, type Ranked, type RankTask, rankWithPlan, TIERS, type Tier } from "./ranking.ts";
import { DEFAULTS, type Settings, validate } from "./settings.ts";
import { now } from "./users.ts";

export type { Brief, TaskView };

export const ACTIVE = ["open", "in_progress", "waiting", "suggested_done"];
export const CLOSED = ["completed", "cancelled"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type Actor = "web" | "bot";

export async function loadSettings(ws: Db): Promise<{ settings: Settings; version: number; updated_at: string }> {
  const row = await ws.one("SELECT version, data_json, updated_at FROM settings WHERE id = 1");
  if (!row) return { settings: DEFAULTS, version: 0, updated_at: "" };
  try {
    return {
      settings: validate(JSON.parse(str(row.data_json))),
      version: num(row.version),
      updated_at: str(row.updated_at),
    };
  } catch {
    return { settings: DEFAULTS, version: num(row.version), updated_at: str(row.updated_at) };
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

function rankTask(row: Row): RankTask {
  return {
    id: str(row.id),
    title: str(row.title),
    kind: str(row.kind) || "task",
    origin: str(row.origin) || "other",
    impact: str(row.impact) || "none",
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
  const t: TaskView = {
    id: str(row.id),
    revision: num(row.revision) || 1,
    title: str(row.title),
    project: str(row.project),
    kind: str(row.kind) || "task",
    origin: str(row.origin),
    status: str(row.status),
    due_date: row.due_date === null ? null : str(row.due_date) || null,
    planned_date: row.planned_date === null ? null : str(row.planned_date) || null,
    notes: str(row.notes),
    link: str(row.link),
    requester: str(row.requester),
    waiting_on_me: str(row.waiting_on_me),
    source_id: row.source_id === null ? null : str(row.source_id) || null,
    personal_title: num(row.user_title) === 1,
    priority: typeof f.priority === "string" ? f.priority : "",
    source_status: typeof f.status === "string" ? f.status : "",
    flags: Array.isArray(f.flags) ? (f.flags as unknown[]).map(String) : [],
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

export async function brief(ws: Db, settings: Settings, at = Date.now()): Promise<Brief> {
  const tz = settings.user.timezone;
  const today = dayIn(at, tz);
  const marks = ACTIVE.map(() => "?").join(", ");
  const fyiCutoff = new Date(at - settings.ranking.fyi_days * 86_400_000).toISOString();
  const [active, closed, notes, fyi] = await ws.many([
    { sql: `SELECT * FROM tasks WHERE status IN (${marks})`, args: ACTIVE },
    {
      sql: "SELECT count(*) AS n FROM tasks WHERE status IN ('completed', 'cancelled') AND completed_at >= ?",
      args: [new Date(at - 86_400_000).toISOString()],
    },
    {
      sql: "SELECT id, title, who, due, link FROM notes WHERE closed_at IS NULL AND type = 'waiting' ORDER BY first_seen DESC LIMIT 20",
    },
    {
      sql: `SELECT id, type, title, link, first_seen FROM notes WHERE closed_at IS NULL
            AND (type = 'info' OR (type IN ('announcement', 'learning') AND first_seen >= ?))
            ORDER BY first_seen DESC LIMIT 100`,
      args: [fyiCutoff],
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
    top,
    tiers: out,
    counts: {
      open: (active ?? []).length,
      overdue: Object.values(out)
        .flat()
        .filter((t) => (t.overdue ?? 0) > 0).length,
      closed_today: num(closed?.[0]?.n),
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
  };
}

/** Hides an info, announcement or learning note, or a promise from someone else. */
export async function dismissNote(ws: Db, id: string, actor: Actor): Promise<void> {
  const res = await ws.tx([
    { sql: "UPDATE notes SET closed_at = ? WHERE id = ? AND closed_at IS NULL RETURNING id", args: [now(), id] },
  ]);
  if (!res[0]?.length) throw new HttpError(404, "not_found", `Note ${id} was not found or is already dismissed.`);
  void actor;
}

export async function search(
  ws: Db,
  settings: Settings,
  opts: { q?: string; status?: "active" | "closed" | "all"; limit?: number },
): Promise<TaskView[]> {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const status = opts.status ?? "active";
  if (status !== "all") {
    const list = status === "active" ? ACTIVE : CLOSED;
    where.push(`status IN (${list.map(() => "?").join(", ")})`);
    args.push(...list);
  }
  const q = (opts.q ?? "").trim().slice(0, 100);
  if (q) {
    where.push("(title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\' OR id = ? OR project LIKE ? ESCAPE '\\')");
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    args.push(like, like, q.toUpperCase(), like);
  }
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
  const rows = await ws.all(
    `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY COALESCE(completed_at, updated_at) DESC LIMIT ${limit}`,
    args,
  );
  const tz = settings.user.timezone;
  const today = dayIn(Date.now(), tz);
  return rows.map((row) =>
    ACTIVE.includes(str(row.status)) ? view(row, rankWithPlan(rankTask(row), settings.ranking, today, tz)) : view(row),
  );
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
    sources = (JSON.parse(str(row.sources_json) || "[]") as unknown[]).map(String).slice(0, 12);
  } catch {
    sources = [];
  }
  const evidence: Evidence[] = [];
  if (sources.length) {
    const raw = await ws.all(
      `SELECT source_key, source_type, container, thread_id, item_timestamp, payload_json FROM raw_items WHERE source_key IN (${sources.map(() => "?").join(", ")})`,
      sources,
    );
    const byKey = new Map(raw.map((r) => [str(r.source_key), r]));
    for (const key of sources) {
      const r = byKey.get(key);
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
  if (typeof v !== "string" || !DATE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)))
    throw new HttpError(422, "invalid", `${field} must be a date as YYYY-MM-DD, or null.`);
  return v;
}

function checkText(v: unknown, field: string, max: number, required = false): string {
  if (typeof v !== "string") throw new HttpError(422, "invalid", `${field} must be text.`);
  const s = v.replace(/\s+/g, field === "notes" ? " " : " ").trim();
  const value = field === "notes" ? v.trim() : s;
  if (required && !value) throw new HttpError(422, "invalid", `${field} cannot be empty.`);
  if (value.length > max) throw new HttpError(422, "invalid", `${field} is longer than ${max} characters.`);
  return value;
}

export type AddInput = {
  title: unknown;
  planned_date?: unknown;
  due_date?: unknown;
  notes?: unknown;
  project?: unknown;
  op_id?: unknown;
};

export async function addTask(ws: Db, input: AddInput, actor: Actor): Promise<TaskView> {
  const title = checkText(input.title, "title", 300, true);
  const planned = input.planned_date === undefined ? null : checkDate(input.planned_date, "planned_date");
  const due = input.due_date === undefined ? null : checkDate(input.due_date, "due_date");
  const notes = input.notes === undefined ? "" : checkText(input.notes, "notes", 4000);
  const project = input.project === undefined ? "General" : checkText(input.project, "project", 80) || "General";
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
      {
        sql: `INSERT INTO tasks (id, title, project, origin, category, status, priority, due_date, notes, created_at,
               updated_at, kind, first_seen, last_activity, user_title, facts_json, planned_date, revision, created_by)
              VALUES (?, ?, ?, 'other', 'action', 'open', 'medium', ?, ?, ?, ?, 'task', ?, ?, 1, ?, ?, 1, ?)`,
        args: [id, title, project, due, notes, at, at, at, at, facts, planned, actor],
      },
      {
        sql: "INSERT INTO sync_state(key, value) VALUES ('next_task_seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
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
      if (err instanceof DbError && err.guard) continue;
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
  project?: unknown;
};

async function current(ws: Db, id: string): Promise<Row> {
  const row = await ws.one("SELECT * FROM tasks WHERE id = ?", [id]);
  if (!row) throw new HttpError(404, "not_found", `Task ${id} was not found.`);
  return row;
}

async function guarded(
  ws: Db,
  id: string,
  revision: unknown,
  sets: string[],
  args: (string | number | null)[],
  actor: Actor,
  action: string,
  changes: Record<string, unknown>,
): Promise<TaskView> {
  if (typeof revision !== "number" || !Number.isInteger(revision))
    throw new HttpError(422, "invalid", "revision is required: send the revision you last read.");
  const at = now();
  try {
    const res = await ws.tx(
      [
        {
          sql: `UPDATE tasks SET ${[...sets, "revision = revision + 1", "updated_at = ?"].join(", ")} WHERE id = ?`,
          args: [...args, at, id],
        },
        {
          sql: "INSERT INTO task_history(task_id, at, actor, action, changes_json) VALUES (?, ?, ?, ?, ?)",
          args: [id, at, actor, action, JSON.stringify(changes)],
        },
        { sql: "SELECT * FROM tasks WHERE id = ?", args: [id] },
      ],
      { sql: "(SELECT revision FROM tasks WHERE id = ?) = ?", args: [id, revision] },
    );
    const row = res[2]?.[0];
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
  if (input.due_date !== undefined) {
    if (str(row.kind) === "rsvp")
      throw new HttpError(422, "invalid", "An invite's date comes from the calendar. Plan it instead.");
    const due = checkDate(input.due_date, "due_date");
    sets.push(
      "due_date = ?",
      "due_quote = ''",
      "facts_json = json_set(COALESCE(facts_json, '{}'), '$.my_due', json('true'))",
    );
    args.push(due);
    changes.due_date = due;
  }
  if (input.notes !== undefined) {
    const notes = checkText(input.notes, "notes", 4000);
    sets.push("notes = ?");
    args.push(notes);
    changes.notes = notes.length > 80 ? `${notes.slice(0, 80)}…` : notes;
  }
  if (input.project !== undefined) {
    const project = checkText(input.project, "project", 80) || "General";
    sets.push("project = ?");
    args.push(project);
    changes.project = project;
  }
  if (!sets.length)
    throw new HttpError(422, "invalid", "Nothing to change: send title, planned_date, due_date, notes or project.");
  return guarded(ws, id, input.revision, sets, args, actor, "edit", changes);
}

export async function setStatus(
  ws: Db,
  id: string,
  revision: unknown,
  action: "complete" | "drop" | "reopen",
  actor: Actor,
  outcome?: unknown,
): Promise<TaskView> {
  const row = await current(ws, id);
  const status = str(row.status);
  if (action === "reopen") {
    if (!CLOSED.includes(status)) throw new HttpError(422, "invalid", `Task ${id} is not closed.`);
    return guarded(
      ws,
      id,
      revision,
      ["status = 'open'", "completed_at = NULL", "closed_by = ''", "closed_token = ''"],
      [],
      actor,
      "reopen",
      {},
    );
  }
  if (CLOSED.includes(status)) throw new HttpError(422, "invalid", `Task ${id} is already closed.`);
  const note = outcome === undefined ? "" : checkText(outcome, "outcome", 300);
  return guarded(
    ws,
    id,
    revision,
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

export function pickSettingsUpdate(input: unknown): Settings {
  return validate(input);
}
