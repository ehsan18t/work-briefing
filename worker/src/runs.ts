// Refresh runs: request, dispatch to the user's runner repository, status, and the cron schedule.

import type { Runner, RunView } from "../../shared/types.ts";
import { retireCompletedHostedSlot } from "./ai_hosted_apply.ts";
import { budgetLeft, type SubrequestBudget, spendBudget } from "./calendar_sync.ts";
import { open, seal } from "./crypto.ts";
import { type Db, DbError, num, type Row, type Stmt, str } from "./db.ts";
import { HttpError } from "./http.ts";
import { dayIn, hourIn } from "./ranking.ts";
import { loadSettings } from "./tasks.ts";
import { control, now, toUser, type User, workspace } from "./users.ts";

export type { Runner, RunView };

const GH = "https://api.github.com";
const WORKFLOW = "refresh.yml";
const LEASE_MS = 20 * 60_000;
const START_TIMEOUT_MS = 30 * 60_000;
const QUEUED_TIMEOUT_MS = 12 * 3_600_000;
// Runner read, dispatch reservation, GitHub POST, confirmation/refusal, optional runner status.
const DISPATCH_COST = 5;
const ACTIVE = ["queued", "dispatched", "running"];
const LIST_COLUMNS =
  "id, trigger, state, debug, stage, problem, created_at, dispatched_at, claimed_at, finished_at, gh_run_url, backfill_days, sources_json, counts_json";

function gh(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "work-briefing",
  };
}

export async function runner(env: Env, user: User): Promise<Runner | null> {
  const row = await control(env).one("SELECT * FROM runners WHERE user_id = ?", [user.id]);
  return row
    ? {
        repo: str(row.repo),
        status: str(row.status),
        checked_at: str(row.checked_at),
        token_expires: str(row.token_expires),
        default_branch: str(row.default_branch),
      }
    : null;
}

function isValidRepo(repo: string): boolean {
  const [owner, name, ...extra] = repo.split("/");
  if (extra.length || !owner || !name) return false;
  if (owner === "." || owner === ".." || name === "." || name === "..") return false;
  return /^[A-Za-z0-9_.-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(name);
}

// Changing/removing the runner must revoke hosted authority even when the runtime flag is off.
// The mutation and generation change share one Control transaction; never reconnect implicitly.
export async function changeRunnerIdentity(db: Db, owner: string, mutation: Stmt) {
  const migration = await db.one(
    "SELECT 1 AS installed FROM sqlite_schema WHERE type='table' AND name='ai_hosted_intents'",
  );
  if (!migration) return db.run(mutation.sql, mutation.args);
  await db.tx(
    [
      {
        sql: "UPDATE ai_runtime_workspaces SET enabled=0,authorization_generation=authorization_generation+1 WHERE owner_id=?",
        args: [owner],
      },
      {
        sql: "UPDATE ai_hosted_intents SET state='cancelled',lease_hash=NULL WHERE owner_id=? AND state='active'",
        args: [owner],
      },
      { sql: "UPDATE ai_runtime_grants SET revoked=1 WHERE owner_id=?", args: [owner] },
      {
        sql: "DELETE FROM ai_hosted_installations WHERE workspace_id IN (SELECT workspace_id FROM ai_runtime_workspaces WHERE owner_id=?)",
        args: [owner],
      },
      mutation,
    ],
    {
      sql: "NOT EXISTS(SELECT 1 FROM ai_runtime_workspaces WHERE owner_id=? AND authorization_generation>=9007199254740991)",
      args: [owner],
    },
  );
}

/** Tests the dispatch token by reading the repository and its refresh workflow, then stores it sealed. */
export async function connectRunner(env: Env, user: User, repo: string, token: string): Promise<Runner> {
  if (!isValidRepo(repo)) throw new HttpError(422, "invalid", "Use owner/repo.");
  if (!token || token.length > 400) throw new HttpError(422, "invalid", "Paste the dispatch token.");
  const repoRes = await fetch(`${GH}/repos/${repo}`, { headers: gh(token) });
  if (!repoRes.ok)
    throw new HttpError(
      422,
      "runner",
      `GitHub refused the token for ${repo} (HTTP ${repoRes.status}). Check its repository access.`,
    );
  const info = (await repoRes.json()) as { default_branch?: string };
  const wf = await fetch(`${GH}/repos/${repo}/actions/workflows/${WORKFLOW}`, { headers: gh(token) });
  if (!wf.ok)
    throw new HttpError(
      422,
      "runner",
      `${repo} has no readable ${WORKFLOW} (HTTP ${wf.status}). Fork the project, or sync your fork, and give the token Actions access.`,
    );
  const expires = repoRes.headers.get("github-authentication-token-expiration") ?? "";
  const sealed = await seal(env.APP_KEY, `dispatch:${user.id}`, token);
  await changeRunnerIdentity(control(env), user.id, {
    sql: `INSERT INTO runners(user_id, repo, token_enc, token_expires, status, checked_at, default_branch) VALUES (?, ?, ?, ?, 'ok', ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET repo = excluded.repo, token_enc = excluded.token_enc, token_expires = excluded.token_expires,
       status = 'ok', checked_at = excluded.checked_at, default_branch = excluded.default_branch`,
    args: [user.id, repo, sealed, expires, now(), info.default_branch ?? "main"],
  });
  return (await runner(env, user)) as Runner;
}

export async function removeRunner(env: Env, user: User): Promise<void> {
  await changeRunnerIdentity(control(env), user.id, { sql: "DELETE FROM runners WHERE user_id = ?", args: [user.id] });
}

function runView(r: Row): RunView {
  const parse = <T>(v: unknown, d: T): T => {
    try {
      return JSON.parse(str(v as string) || "null") ?? d;
    } catch {
      return d;
    }
  };
  return {
    id: str(r.id),
    trigger: str(r.trigger),
    state: str(r.state),
    ai_mode: str(r.ai_mode) || "legacy",
    debug: num(r.debug) === 1,
    stage: str(r.stage),
    problem: str(r.problem),
    created_at: str(r.created_at),
    dispatched_at: str(r.dispatched_at),
    claimed_at: str(r.claimed_at),
    finished_at: str(r.finished_at),
    log_url: str(r.gh_run_url),
    backfill_days: num(r.backfill_days),
    sources: parse(r.sources_json, {}),
    counts: parse(r.counts_json, {}),
    ...(typeof r.log === "string" ? { log: r.log } : {}),
  };
}

export async function latestRuns(ws: Db, limit = 10): Promise<RunView[]> {
  // The private log stays out of lists, which are polled; one run's page loads it.
  const query = (mode: string) =>
    ws.all(`SELECT ${LIST_COLUMNS}, ${mode} FROM runs ORDER BY created_at DESC LIMIT ${Math.min(limit, 50)}`);
  try {
    return (await query("ai_mode")).map(runView);
  } catch (err) {
    if (!(err instanceof DbError) || !/no such column: ai_mode/i.test(err.message)) throw err;
    return (await query("'legacy' AS ai_mode")).map(runView); // Pre-0015 workspace, no protected runs possible.
  }
}

export async function getRun(ws: Db, id: string): Promise<RunView> {
  const row = await ws.one("SELECT * FROM runs WHERE id = ?", [id]);
  if (!row) throw new HttpError(404, "not_found", "Run not found.");
  return runView(row);
}

function expireStmts(t = Date.now()): Stmt[] {
  const stamp = now();
  return [
    {
      // A new claim generation fences off the old job: its later writes and its finish are refused.
      sql: "UPDATE runs SET state = 'failed', claim_gen = claim_gen + 1, problem = 'The job stopped responding.', finished_at = ? WHERE state = 'running' AND heartbeat_at < ?",
      args: [stamp, new Date(t - 2 * LEASE_MS).toISOString()],
    },
    {
      sql: "UPDATE runs SET state = 'failed', problem = 'The job never claimed this run. Check the Actions tab of your runner repository: workflows may be disabled, or TURSO_AUTH_TOKEN may have expired (Settings → Connections).', finished_at = ? WHERE state = 'dispatched' AND dispatched_at < ?",
      args: [stamp, new Date(t - START_TIMEOUT_MS).toISOString()],
    },
    {
      // Limit the wait for a compatible dispatcher; legacy rows can also use the six-hourly backstop.
      sql: "UPDATE runs SET state = 'failed', problem = CASE WHEN problem = '' THEN 'The refresh never started.' ELSE problem END, finished_at = ? WHERE state = 'queued' AND created_at < ?",
      args: [stamp, new Date(t - QUEUED_TIMEOUT_MS).toISOString()],
    },
  ];
}

/** Returns the active run, or queues and dispatches a new one. Repeat requests return the same ID. */
export async function requestRun(
  env: Env,
  user: User,
  trigger: "web" | "bot" | "schedule",
  debug = false,
  backfillDays = 0,
  budget?: SubrequestBudget,
  mode: "legacy" | "sources_only" = "legacy",
): Promise<{ run: RunView; created: boolean }> {
  const ws = workspace(env, user);
  const marks = ACTIVE.map(() => "?").join(", ");
  const id = crypto.randomUUID();
  const protectedRun = mode === "sources_only";
  // Source-only queue remains fenced by Workspace triggers. Best-effort cleanup can only
  // retire the exact already-proved terminal hosted writer; other slots still deny this run.
  if (protectedRun) await retireCompletedHostedSlot(control(env), user.id, ws).catch(() => false);
  const days = Math.max(0, Math.min(Math.trunc(backfillDays), 90));
  // Test the hard claim fence in the insertion statement itself. A v15 workspace already has
  // ai_mode, but it cannot safely admit protected runs while an old runner may still claim them.
  const fenced = "EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = 'source_sync_claim_v1')";
  const workspaceUpdate = () =>
    new HttpError(409, "workspace_update", "Update the workspace before starting a Sync only run.");
  // Batch expire + conditional insert + active read into ONE Turso subrequest.
  spendBudget(budget, 1);
  const results = await ws
    .many([
      ...expireStmts(),
      {
        sql: `INSERT INTO runs(id, trigger, state, debug, created_at, backfill_days${protectedRun ? ", ai_mode, source_requested_days" : ""})
            SELECT ?, ?, 'queued', ?, ?, ?${protectedRun ? ", 'sources_only', ?" : ""} WHERE NOT EXISTS (SELECT 1 FROM runs WHERE state IN (${marks})) ${protectedRun ? `AND ${fenced}` : ""}`,
        args: [id, trigger, debug ? 1 : 0, now(), days, ...(protectedRun ? [days] : []), ...ACTIVE],
      },
      {
        sql: `SELECT * FROM runs WHERE state IN (${marks}) ${protectedRun ? `AND ${fenced}` : ""} ORDER BY created_at LIMIT 1`,
        args: ACTIVE,
      },
    ])
    .catch((err: unknown) => {
      if (err instanceof DbError && err.message.includes("Hosted enrollment or active slot prevents refresh"))
        throw new HttpError(
          409,
          "active_run_conflict",
          "This workspace is using hosted AI. Use Sync only or finish the active run.",
        );
      if (
        protectedRun &&
        err instanceof DbError &&
        /(?:has no column named|no such column:) (?:ai_mode|source_requested_days)/i.test(err.message)
      )
        throw workspaceUpdate();
      throw err;
    });
  const active = results[results.length - 1]?.[0];
  if (!active && protectedRun) throw workspaceUpdate();
  if (!active) throw new HttpError(500, "internal", "The run could not be queued.");
  const created = str(active.id) === id;
  if (
    (str(active.ai_mode) || "legacy") !== mode ||
    (protectedRun && (num(active.debug) !== Number(debug) || active.source_requested_days !== days))
  )
    throw new HttpError(
      409,
      "active_run_conflict",
      "A different refresh is active. Wait for it to finish or cancel it first.",
    );
  if (created || str(active.state) === "queued") {
    await dispatch(env, user, ws, str(active.id), num(active.debug) === 1, budget);
  }
  spendBudget(budget, 1);
  return { run: await getRun(ws, str(active.id)), created };
}

export async function dispatch(
  env: Env,
  user: User,
  ws: Db,
  runId: string,
  debug: boolean,
  budget?: SubrequestBudget,
): Promise<void> {
  spendBudget(budget, 1);
  const row = await control(env).one("SELECT * FROM runners WHERE user_id = ?", [user.id]);
  if (!row) {
    spendBudget(budget, 1);
    await ws.run("UPDATE runs SET problem = ? WHERE id = ? AND state = 'queued'", [
      "Connect a synced runner repository in Settings to dispatch this refresh.",
      runId,
    ]);
    return;
  }
  const repo = str(row.repo);
  let token: string;
  try {
    token = await open(env.APP_KEY, `dispatch:${user.id}`, str(row.token_enc));
  } catch {
    spendBudget(budget, 1);
    await markRunner(env, user, row, "reconnect");
    return;
  }
  // A lost response (including a lost DB acknowledgement before the POST) must not
  // cause another launch. A runner can still claim this row, or START_TIMEOUT_MS expires it.
  const stamp = new Date().toISOString();
  spendBudget(budget, 1);
  const reserved = await ws.one(
    "UPDATE runs SET state = 'dispatched', dispatched_at = ?, problem = ? WHERE id = ? AND state = 'queued' RETURNING *",
    [stamp, "Dispatch not confirmed. Waiting for the runner to claim this refresh.", runId],
  );
  if (!reserved) return;
  const mode = str(reserved.ai_mode) || "legacy";
  const owned = "WHERE id = ? AND state = 'dispatched' AND dispatched_at = ? RETURNING id";
  if (mode !== "legacy" && mode !== "sources_only") {
    spendBudget(budget, 1);
    await ws.one(`UPDATE runs SET state = 'needs_update', problem = 'Unsupported refresh mode.' ${owned}`, [
      runId,
      stamp,
    ]);
    return;
  }

  spendBudget(budget, 1);
  const res = await fetch(`${GH}/repos/${repo}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: "POST",
    redirect: "manual",
    headers: { ...gh(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      ref: str(row.default_branch) || "main",
      inputs: {
        run_id: runId,
        debug: debug ? "true" : "false",
        ...(mode === "sources_only" ? { sources_only_v1: "true" } : {}),
      },
      return_run_details: true,
    }),
  }).catch(() => null);
  if (!res) return;
  if (res.status === 422 && mode === "sources_only") {
    // GitHub rejects undeclared workflow inputs. Do not retry without the versioned contract.
    spendBudget(budget, 1);
    await ws.one(`UPDATE runs SET state = 'needs_update', finished_at = ?, problem = ? ${owned}`, [
      now(),
      "GitHub refused the Sync only dispatch. Verify the branch and sync your runner fork before trying again.",
      runId,
      stamp,
    ]);
    return;
  }
  if (res.status === 200 || res.status === 204) {
    let ghId: string | null = null;
    let url: string | null = null;
    if (res.status === 200) {
      const data = (await res.json().catch(() => null)) as { workflow_run_id?: number; html_url?: string } | null;
      ghId = data?.workflow_run_id ? String(data.workflow_run_id) : null;
      url = data?.html_url ?? (ghId ? `https://github.com/${repo}/actions/runs/${ghId}` : null);
    }
    spendBudget(budget, 1);
    const confirmed = await ws.one(
      `UPDATE runs SET problem = '', gh_run_id = COALESCE(?, gh_run_id), gh_run_url = COALESCE(?, gh_run_url) ${owned}`,
      [ghId, url, runId, stamp],
    );
    if (confirmed && str(row.status) !== "ok") {
      spendBudget(budget, 1);
      await markRunner(env, user, row, "ok");
    }
    return;
  }

  // Requeue only a refusal, never an ambiguous timeout or server error.
  if (![400, 401, 403, 404, 422, 429].includes(res.status)) return;
  const reconnect = res.status === 401 || res.status === 403 || res.status === 404;
  const problem = reconnect
    ? "Reconnect your runner repository: GitHub refused the dispatch token."
    : `GitHub did not accept the refresh (HTTP ${res.status}). It will be retried.`;
  spendBudget(budget, 1);
  const refused = await ws.one(`UPDATE runs SET state = 'queued', dispatched_at = NULL, problem = ? ${owned}`, [
    problem,
    runId,
    stamp,
  ]);
  if (refused && reconnect) {
    spendBudget(budget, 1);
    await markRunner(env, user, row, "reconnect");
  }
}

/**
 * Stops a queued, dispatched or running refresh. The run is marked cancelled and its claim
 * generation moves on, so a job still running fails its next checkpoint and writes nothing
 * more; what it saved before stays. The GitHub Actions run is also cancelled, best effort.
 */
export async function cancelRun(env: Env, user: User, runId: string): Promise<RunView> {
  const ws = workspace(env, user);
  const marks = ACTIVE.map(() => "?").join(", ");
  const rows = await ws.all(
    `UPDATE runs SET state = 'cancelled', claim_gen = claim_gen + 1, finished_at = ?,
       problem = 'Cancelled on the website. Anything saved before that is kept.'
     WHERE id = ? AND state IN (${marks}) RETURNING gh_run_id`,
    [now(), runId, ...ACTIVE],
  );
  if (!rows.length) {
    await getRun(ws, runId); // 404 when the run does not exist.
    throw new HttpError(409, "not_active", "This refresh has already finished.");
  }
  const ghRun = str(rows[0]?.gh_run_id);
  const row = ghRun ? await control(env).one("SELECT * FROM runners WHERE user_id = ?", [user.id]) : undefined;
  if (row && /^\d+$/.test(ghRun)) {
    try {
      const token = await open(env.APP_KEY, `dispatch:${user.id}`, str(row.token_enc));
      await fetch(`${GH}/repos/${str(row.repo)}/actions/runs/${ghRun}/cancel`, { method: "POST", headers: gh(token) });
    } catch {
      // The job stops at its next checkpoint anyway.
    }
  }
  return getRun(ws, runId);
}

async function markRunner(env: Env, user: User, runnerRow: Row, status: string): Promise<void> {
  await control(env).run("UPDATE runners SET status = ?, checked_at = ? WHERE user_id = ? AND token_enc = ?", [
    status,
    now(),
    user.id,
    str(runnerRow.token_enc),
  ]);
}

/** Every 15 minutes: retry queued runs, expire stuck ones, and start the morning refresh. */
export async function scheduled(
  env: Env,
  prefetchedUsers?: User[],
  settingsCache?: Map<string, { settings: import("./settings.ts").Settings; version: number }>,
  runnerUserIds?: Set<string>,
  budget?: SubrequestBudget,
): Promise<void> {
  const users =
    prefetchedUsers ??
    (() => {
      spendBudget(budget, 1);
      return control(env).all("SELECT * FROM users");
    })().then((rows) => rows.map(toUser));
  const list = await users;
  for (const user of list) {
    if (budgetLeft(budget) < 2) break;
    try {
      const ws = workspace(env, user);
      // Batch expire + queued-run lookup into one Turso subrequest using the exact same rules as expire().
      spendBudget(budget, 1);
      const [, , , queuedRows = []] = await ws.many([
        ...expireStmts(),
        { sql: "SELECT id, debug FROM runs WHERE state = 'queued' ORDER BY created_at LIMIT 1" },
      ]);
      const queued = queuedRows[0];
      if (queued && budgetLeft(budget) >= DISPATCH_COST) {
        await dispatch(env, user, ws, str(queued.id), num(queued.debug) === 1, budget);
      }
      if (budgetLeft(budget) < 1) break;
      const hasRunner = runnerUserIds
        ? runnerUserIds.has(user.id)
        : Boolean(
            await (() => {
              spendBudget(budget, 1);
              return runner(env, user);
            })(),
          );
      if (!hasRunner) continue;
      let loaded = settingsCache?.get(user.id);
      if (!loaded) {
        if (budgetLeft(budget) < 2) continue;
        spendBudget(budget, 1);
        const fresh = await loadSettings(ws);
        loaded = { settings: fresh.settings, version: fresh.version };
      }
      const { settings, version } = loaded;
      if (!version) continue;
      const tz = settings.user.timezone;
      const day = dayIn(Date.now(), tz);
      if (user.last_scheduled_day === day || hourIn(Date.now(), tz) < settings.user.morning_hour) continue;
      // Reserve full budget for requestRun + last_scheduled_day update so a morning run is never dispatched twice.
      if (budgetLeft(budget) < DISPATCH_COST + 3) continue;
      await requestRun(env, user, "schedule", false, 0, budget);
      spendBudget(budget, 1);
      await control(env).run("UPDATE users SET last_scheduled_day = ? WHERE id = ?", [day, user.id]);
    } catch (err) {
      console.error("schedule failed for a user", err instanceof Error ? err.name : "unknown");
    }
  }
}
