// /mcp: a stateless MCP server (Streamable HTTP, JSON responses) over the same task handlers.
// Authorization: Bearer <bot key>. Keys never travel in the URL.
import { bearer, HttpError, json } from "./http.ts";
import { getRun, latestRuns, requestRun } from "./runs.ts";
import {
  addTask,
  brief,
  detail,
  dismissNote,
  editTask,
  loadSettings,
  search,
  setStatus,
  type TaskView,
} from "./tasks.ts";
import { userByKey, workspace } from "./users.ts";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const DATE = { type: ["string", "null"], description: "YYYY-MM-DD, or null to clear" };
const PRIORITY = {
  type: ["string", "null"],
  enum: ["urgent", "high", "medium", "low", "", null],
  description: "App-local priority (independent of Jira): urgent, high, medium, low, or empty/null for auto.",
};

const TOOLS = [
  {
    name: "get_brief",
    description: "Today's brief: the top three actions with reasons, then every open task by tier.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "search_tasks",
    description:
      "Find tasks across the whole history by words or ID; small typos still match. Without a query, lists tasks by latest activity. Filter by status (active by default) and by last activity with since/until. Pass next_cursor back as cursor for the next page.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words or a task ID. Optional." },
        status: { type: "string", enum: ["active", "closed", "all"] },
        since: { type: "string", description: "Last activity on or after this date (YYYY-MM-DD) or ISO time." },
        until: { type: "string", description: "Last activity before this date or ISO time." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Results per page, 50 by default." },
        cursor: { type: "string", description: "next_cursor from the previous page." },
      },
    },
  },
  {
    name: "get_task",
    description: "One task with its evidence and edit history. Returns its revision for edits.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "add_task",
    description: "Add a manual task. Send op_id to make retries safe.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        planned_date: DATE,
        due_date: DATE,
        priority: PRIORITY,
        notes: { type: "string" },
        project: { type: "string" },
        op_id: { type: "string" },
      },
      required: ["title"],
    },
  },
  {
    name: "edit_task",
    description:
      "Change title, planned_date, due_date, priority, notes or project in this app (never alters Jira). Omitted fields are kept; null clears a date; '' or null resets priority to auto. Needs the revision you last read.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        revision: { type: "integer" },
        title: { type: "string" },
        planned_date: DATE,
        due_date: DATE,
        priority: PRIORITY,
        notes: { type: "string" },
        project: { type: "string" },
      },
      required: ["id", "revision"],
    },
  },
  ...(["complete", "drop", "reopen"] as const).map((action) => ({
    name: `${action}_task`,
    description: `${action[0]?.toUpperCase()}${action.slice(1)} a task. Needs the revision you last read.`,
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, revision: { type: "integer" }, outcome: { type: "string" } },
      required: ["id", "revision"],
    },
  })),
  {
    name: "dismiss_note",
    description: "Hide an info, announcement or learning note (IDs I-, F-, L-), or a promise from someone else (W-).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "request_refresh",
    description:
      "Start a refresh, or return the one already running. backfill_days reads further back first (0 to 90).",
    inputSchema: { type: "object", properties: { backfill_days: { type: "integer", minimum: 0, maximum: 90 } } },
  },
  {
    name: "get_refresh_status",
    description: "The state of a refresh run, or of the latest one.",
    inputSchema: { type: "object", properties: { run_id: { type: "string" } } },
  },
];

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

function compact(t: TaskView) {
  return {
    id: t.id,
    revision: t.revision,
    title: t.title,
    status: t.status,
    priority: t.priority || "auto",
    due_date: t.due_date,
    planned_date: t.planned_date,
    tier: t.tier,
    reason: t.reason,
    link: t.link,
    project: t.project,
    kind: t.kind,
    re_review: t.re_review || undefined,
  };
}

async function call(env: Env, key: string, name: string, args: Record<string, unknown>): Promise<unknown> {
  const user = await userByKey(env, "bot", key);
  if (!user) throw new HttpError(401, "bad_key", "Bot key refused.");
  const ws = workspace(env, user);
  const id = String(args.id ?? "").toUpperCase();
  switch (name) {
    case "get_brief": {
      const { settings } = await loadSettings(ws);
      const b = await brief(ws, settings);
      return {
        today: b.today,
        upcoming_meetings: b.upcoming_meetings,
        counts: b.counts,
        top: b.top.map(compact),
        tiers: Object.fromEntries(Object.entries(b.tiers).map(([k, v]) => [k, v.map(compact)])),
        waiting_on_others: b.waiting_on_others,
        notes: b.notes,
      };
    }
    case "search_tasks": {
      const { settings } = await loadSettings(ws);
      const status = args.status === "closed" || args.status === "all" ? args.status : "active";
      const opt = (k: string) => (typeof args[k] === "string" && args[k] ? (args[k] as string) : undefined);
      const found = await search(ws, settings, {
        q: String(args.query ?? ""),
        status,
        since: opt("since"),
        until: opt("until"),
        cursor: opt("cursor"),
        limit: Math.min(Number(args.limit) || 50, 100),
      });
      return { tasks: found.tasks.map(compact), next_cursor: found.next_cursor };
    }
    case "get_task": {
      const { settings } = await loadSettings(ws);
      return await detail(ws, settings, id);
    }
    case "add_task":
      return { task: compact(await addTask(ws, args as { title: unknown }, "bot")) };
    case "edit_task":
      return { task: compact(await editTask(ws, id, args as { revision: unknown }, "bot")) };
    case "complete_task":
    case "drop_task":
    case "reopen_task": {
      const action = name.replace("_task", "") as "complete" | "drop" | "reopen";
      return { task: compact(await setStatus(ws, id, args.revision, action, "bot", args.outcome)) };
    }
    case "dismiss_note": {
      if (!/^[FLWI]-\d{1,6}$/.test(id)) throw new HttpError(422, "invalid", "Send a note ID such as I-001.");
      await dismissNote(ws, id, "bot");
      return { ok: true, id };
    }
    case "request_refresh": {
      const days = typeof args.backfill_days === "number" ? args.backfill_days : 0;
      const { run } = await requestRun(env, user, "bot", false, days);
      return { run };
    }
    case "get_refresh_status": {
      if (typeof args.run_id === "string" && /^[0-9a-f-]{36}$/.test(args.run_id))
        return { run: await getRun(ws, args.run_id) };
      return { run: (await latestRuns(ws, 1))[0] ?? null };
    }
    default:
      throw new HttpError(404, "unknown_tool", `Unknown tool ${name}.`);
  }
}

async function handle(env: Env, key: string, msg: Rpc): Promise<Record<string, unknown> | null> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  if (msg.id === undefined) return null; // A notification.
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return reply({
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "work-briefing", version: "1.0.0" },
        instructions:
          "Tasks from the user's work briefing. Read a task's revision before editing it; a 409-style conflict returns the latest values.",
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const data = await call(env, key, name, args);
        return reply({
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
          isError: false,
        });
      } catch (err) {
        if (err instanceof HttpError) {
          if (err.status === 401) throw err;
          const data = { error: err.code, message: err.message, ...(err.body ?? {}) };
          return reply({ content: [{ type: "text", text: JSON.stringify(data) }], isError: true });
        }
        throw err;
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

export async function handleMcp(req: Request, env: Env): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const key = bearer(req);
  if (!(await userByKey(env, "bot", key))) {
    return json({ error: "bad_key", message: "Send Authorization: Bearer <bot key>." }, 401, {
      "WWW-Authenticate": 'Bearer realm="work-briefing"',
    });
  }
  let msg: Rpc | Rpc[];
  try {
    msg = (await req.json()) as Rpc | Rpc[];
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  if (Array.isArray(msg)) {
    const out = (await Promise.all(msg.map((m) => handle(env, key, m)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202 });
  }
  const out = await handle(env, key, msg);
  return out ? json(out) : new Response(null, { status: 202 });
}
