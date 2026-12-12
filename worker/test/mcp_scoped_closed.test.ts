import assert from "node:assert/strict";
import { test } from "node:test";
import { moneyWorker, workspace } from "./money_fixture.ts";

test("get_brief counts only closures in the requested task scope over the last 24 hours", async (t) => {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  const { rpc } = await moneyWorker(t, db, sql);
  const insert = sql.prepare(
    `INSERT INTO tasks (id, title, notes, project, status, scope, created_at, updated_at, last_activity, completed_at)
     VALUES (?, 'Task', '', 'General', ?, ?, ?, ?, ?, ?)`,
  );
  const now = Date.now();
  const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  const add = (id: string, status: string, scope: string, hours: number) =>
    insert.run(id, status, scope, ago(48), ago(hours), ago(hours), ago(hours));
  const count = async (scope?: string) => (await rpc("get_brief", { scope })).counts.closed_today;

  add("T-001", "completed", "work", 23);
  add("T-002", "completed", "personal", 25);
  add("T-003", "open", "personal", 1);
  assert.equal(await count("personal"), 0);
  assert.equal(await count("work"), 1);

  add("T-004", "cancelled", "personal", 1);
  add("T-005", "completed", " personal ", 2);
  assert.equal(await count("work"), 1);
  assert.equal(await count("personal"), 2);
  assert.equal(await count("all"), 3);
  assert.equal(await count(), 3);
});
