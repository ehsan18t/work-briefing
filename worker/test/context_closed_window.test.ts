import assert from "node:assert/strict";
import { test } from "node:test";
import { getContext } from "../src/context.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

test("context filters by closure before ranking or limiting, without changing task activity search", async (t) => {
  const now = "2026-03-31T12:00:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
  const { sql, db } = workspace();
  const { request, rpc, session } = await moneyWorker(t, db, sql);
  const insert = sql.prepare(
    `INSERT INTO tasks (id, title, status, completed_at, created_at, updated_at, last_activity)
     VALUES (?, ?, ?, ?, '2026-01-01', ?, ?)`,
  );
  // More than the search candidate cap, each with stronger text matches and fresher edits.
  for (let i = 100; i < 360; i++) {
    insert.run(`T-${i}`, "Invoice", "completed", "2026-02-01T00:00:00Z", now, now);
  }
  for (const [id, closed] of [
    ["T-001", "2026-03-01T17:59:59.999+06:00"],
    ["T-002", "2026-03-31T08:00:00.001-04:00"],
    ["T-003", null],
    ["T-004", "not a date"],
    ["T-005", "2026-02-30T12:00:00Z"],
  ] as const) {
    insert.run(id, "Invoice", "cancelled", closed, now, now);
  }
  const cutoff = "2026-03-01T07:00:00-05:00";
  insert.run("T-010", "Invoice payment", "completed", cutoff, cutoff, cutoff);
  insert.run("T-011", "Invoice refund", "cancelled", now, now, now);
  insert.run("T-012", "Invoice pending", "open", null, now, now);

  async function rest(query: string, includeClosed = true) {
    const params = new URLSearchParams({ q: query });
    if (!includeClosed) params.set("include_closed", "0");
    const res = await request(
      new Request(`https://app.invalid/api/context?${params}`, { headers: { Cookie: `wb_session=${session}` } }),
    );
    assert.equal(res.status, 200);
    return res.json();
  }
  const ids = (tasks: { id: string }[]) => tasks.map((task) => task.id).sort();
  const recent = ["T-010", "T-011"];
  assert.deepEqual(ids((await rest("")).recently_closed_tasks), recent);
  for (const [query, expected] of [
    ["Invoice", recent],
    ["invoce", recent],
    ["in", recent],
    ["T-100", []],
    ["T-010", ["T-010"]],
  ] as const) {
    assert.deepEqual(ids((await rest(query)).recently_closed_tasks), expected, query);
    assert.deepEqual(ids((await rpc("get_context", { query })).recently_closed_tasks), expected, query);
  }
  for (const ctx of [
    await rest("Invoice", false),
    await rpc("get_context", { query: "Invoice", include_closed: false }),
  ]) {
    assert.deepEqual(ctx.recently_closed_tasks, []);
    assert.deepEqual(ids(ctx.open_tasks), ["T-012"]);
  }
  const edits = await rpc("search_tasks", {
    query: "T-100",
    status: "closed",
    since: "2026-03-20",
    until: "2026-04-01",
  });
  assert.deepEqual(ids(edits.tasks), ["T-100"]);
});

test("a task reopened after matching is not returned as recently closed", async (t) => {
  const { sql, db, settings } = workspace();
  const now = new Date().toISOString();
  sql
    .prepare(`INSERT INTO tasks (id, title, status, completed_at, created_at, updated_at, last_activity)
     VALUES ('T-100', 'Invoice', 'completed', ?, ?, ?, ?)`)
    .run(now, now, now, now);
  const many = db.many.bind(db);
  let reopened = false;
  t.mock.method(db, "many", async (stmts: Parameters<typeof many>[0]) => {
    const results = await many(stmts);
    if (stmts.some((stmt) => stmt.sql.includes("task_search MATCH"))) {
      sql.exec("UPDATE tasks SET status = 'open', completed_at = NULL WHERE id = 'T-100'");
      reopened = true;
    }
    return results;
  });
  const ctx = await getContext(db, settings, { query: "Invoice" });
  assert.ok(reopened);
  assert.deepEqual(ctx.recently_closed_tasks, []);
});
