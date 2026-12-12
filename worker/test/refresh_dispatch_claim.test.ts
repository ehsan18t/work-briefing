import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { b64url, seal, sha256 } from "../src/crypto.ts";
import { Db } from "../src/db.ts";
import { handleMcp } from "../src/mcp.ts";
import { migrations } from "../src/migrations.gen.ts";
import { cancelRun, dispatch, getRun, requestRun, scheduled } from "../src/runs.ts";
import { now, toUser } from "../src/users.ts";
import { workspace } from "./money_fixture.ts";

async function setup(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  for (const m of migrations.control) for (const statement of m.statements) sql.exec(statement);
  const env = { APP_KEY: b64url(new Uint8Array(32)), CONTROL_DB_URL: "https://control.invalid" } as Env;
  const user = toUser({ id: "owner", db_url: "https://workspace.invalid" });
  const key = "wbb_fixture";
  sql
    .prepare(
      "INSERT INTO users(id,email,db_name,db_url,created_at,bot_key_hash) VALUES ('owner','test@example.invalid','local',?,'now',?)",
    )
    .run(user.db_url, await sha256(key));
  sql
    .prepare("INSERT INTO runners(user_id,repo,token_enc) VALUES ('owner','fixture/demo',?)")
    .run(await seal(env.APP_KEY, "dispatch:owner", "fixture"));
  const calls = t.mock.method(Db.prototype, "many", db.many);
  const post = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  const queue = () =>
    sql.prepare("INSERT INTO runs(id,trigger,state,created_at) VALUES ('run','web','queued',?)").run(now());
  const request = () => requestRun(env, user, "web");
  const mcp = async () => {
    const res = await handleMcp(
      new Request("https://app.invalid/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "request_refresh", arguments: {} },
        }),
      }),
      env,
    );
    return (await res.json()).result.structuredContent.run;
  };
  settings.user.morning_hour = 0;
  const cron = async (limit: number, morning = false, lookup = false) => {
    const budget = { used: 0, limit };
    const before = calls.mock.callCount() + post.mock.callCount();
    await scheduled(
      env,
      [user],
      new Map([[user.id, { settings, version: morning ? 1 : 0 }]]),
      lookup ? undefined : new Set([user.id]),
      budget,
    );
    assert.equal(budget.used, calls.mock.callCount() + post.mock.callCount() - before);
    assert.ok(budget.used <= limit);
  };
  return { db, sql, env, user, post, queue, request, mcp, cron };
}

test("MCP, web and cron compete for a queued run but only one sends a dispatch", async (t) => {
  const { queue, post, mcp, request, cron, db } = await setup(t);
  queue();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  post.mock.mockImplementationOnce(async () => {
    started.resolve();
    await resume.promise;
    return Response.json({ workflow_run_id: 42 });
  });
  const running = mcp();
  await started.promise;
  try {
    const web = await request();
    await cron(10);
    assert.equal(web.run.id, "run");
    assert.equal(web.run.state, "dispatched");
    assert.ok(web.run.problem);
    assert.equal(post.mock.callCount(), 1);
  } finally {
    resume.resolve();
  }
  const run = await running;
  assert.equal(run.id, "run");
  assert.equal(run.problem, "");
  assert.equal(run.log_url, "https://github.com/fixture/demo/actions/runs/42");
  assert.equal((await db.one("SELECT gh_run_id FROM runs"))?.gh_run_id, "42");
});

test("concurrent dispatchers must win the conditional update before posting", async (t) => {
  const { env, user, db, post, queue } = await setup(t);
  queue();
  await Promise.all([dispatch(env, user, db, "run", false), dispatch(env, user, db, "run", false)]);
  assert.equal(post.mock.callCount(), 1);
  const run = await getRun(db, "run");
  assert.equal(run.state, "dispatched");
  assert.equal(run.problem, "");
});

test("lost acknowledgement and uncertain responses stay pending until expiry", async (t) => {
  const { sql, post, request, cron, db } = await setup(t);
  for (const status of [0, 408, 499, 503]) {
    sql.exec("DELETE FROM runs");
    post.mock.resetCalls();
    post.mock.mockImplementationOnce(async () => {
      if (!status) throw Error("lost response");
      return new Response(null, { status });
    });
    const { run } = await request();
    assert.equal(run.state, "dispatched");
    assert.ok(run.problem);
    assert.ok(run.dispatched_at);
    await cron(10);
    assert.equal((await request()).run.id, run.id);
    assert.equal(post.mock.callCount(), 1);
    sql.exec("UPDATE runs SET dispatched_at='2000-01-01T00:00:00.000Z'");
    const next = await request();
    assert.equal((await getRun(db, run.id)).state, "failed");
    assert.notEqual(next.run.id, run.id);
    assert.equal(post.mock.callCount(), 2);
  }
});

test("interruption after reservation but before POST does not send on a retry", async (t) => {
  const { db, env, user, post, request, queue, sql } = await setup(t);
  queue();
  const one = db.one.bind(db);
  t.mock.method(db, "one", async (...args: Parameters<Db["one"]>) => {
    await one(...args);
    throw Error("interrupted");
  });
  await assert.rejects(dispatch(env, user, db, "run", false), /interrupted/);
  assert.equal((await request()).run.state, "dispatched");
  assert.equal(post.mock.callCount(), 0);
  sql.exec("UPDATE runs SET dispatched_at='2000-01-01T00:00:00Z'");
  assert.equal((await request()).created, true);
  assert.equal(post.mock.callCount(), 1);
});

test("definite refusal requeues; reconnect and later success use the same run", async (t) => {
  const { db, post, request } = await setup(t);
  post.mock.mockImplementationOnce(async () => new Response(null, { status: 401 }));
  const { run } = await request();
  assert.equal(run.state, "queued");
  assert.match(run.problem, /Reconnect/);
  assert.equal(run.dispatched_at, "");
  assert.equal((await db.one("SELECT status FROM runners"))?.status, "reconnect");
  const retry = (await request()).run;
  assert.equal(retry.id, run.id);
  assert.equal(retry.state, "dispatched");
  assert.equal(retry.problem, "");
  assert.equal((await db.one("SELECT status FROM runners"))?.status, "ok");
});

test("runner claim or cancellation wins over a late confirmation or refusal", async (t) => {
  const { sql, post, request, env, user, queue, db } = await setup(t);
  for (const state of ["running", "cancelled"]) {
    for (const status of [200, 403]) {
      sql.exec("DELETE FROM runs");
      queue();
      post.mock.mockImplementationOnce(async () => {
        if (state === "running")
          sql.exec(
            "UPDATE runs SET state='running',claim_gen=claim_gen+1,problem='',gh_run_id='runner',gh_run_url='runner-url'",
          );
        else await cancelRun(env, user, "run");
        return Response.json({ workflow_run_id: 999 }, { status });
      });
      const { run } = await request();
      assert.equal(run.state, state);
      assert.equal(run.log_url, state === "running" ? "runner-url" : "");
      assert.equal((await db.one("SELECT status FROM runners"))?.status, "ok");
    }
  }
});

test("scheduler reserves five dispatch calls and eight morning calls plus optional runner lookup", async (t) => {
  const { sql, post, queue, cron } = await setup(t);
  queue();
  sql.exec("UPDATE runners SET status='reconnect'");
  await cron(5);
  assert.equal(post.mock.callCount(), 0);
  await cron(6, false, true);
  assert.equal(post.mock.callCount(), 1);
  sql.exec("DELETE FROM runs; UPDATE runners SET status='reconnect'");
  await cron(9, true, true);
  assert.equal(post.mock.callCount(), 1);
  await cron(10, true, true);
  assert.equal(post.mock.callCount(), 2);
  assert.ok(sql.prepare("SELECT last_scheduled_day FROM users").get()?.last_scheduled_day);
});

test("only a configured runner reserves a launch and a rejection cannot mark a replacement", async (t) => {
  const { db, sql, post, request } = await setup(t);
  const saved = await db.one("SELECT * FROM runners");
  sql.exec("DELETE FROM runners");
  const { run } = await request();
  assert.equal(run.state, "queued");
  assert.equal(post.mock.callCount(), 0);
  sql.prepare("INSERT INTO runners(user_id,repo,token_enc) VALUES ('owner','fixture/demo',?)").run(saved?.token_enc);
  post.mock.mockImplementationOnce(async () => {
    sql.exec("UPDATE runners SET token_enc='replacement'");
    return new Response(null, { status: 403 });
  });
  const refused = (await request()).run;
  assert.equal(refused.id, run.id);
  assert.equal(refused.state, "queued");
  assert.equal((await db.one("SELECT status FROM runners"))?.status, "ok");
});
