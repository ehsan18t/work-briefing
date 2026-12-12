import assert from "node:assert/strict";
import { test } from "node:test";
import { moneyWorker, workspace } from "./money_fixture.ts";

test("get_brief selects the first three now/today tasks within the requested scope", async (t) => {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  const { rpc } = await moneyWorker(t, db, sql);
  const insert = sql.prepare(
    `INSERT INTO tasks (id, title, notes, project, status, scope, priority, created_at, updated_at, last_activity)
     VALUES (?, 'Task', '', 'General', 'open', ?, ?, ?, ?, ?)`,
  );
  const now = new Date().toISOString();
  const add = (id: string, scope: string, priority: string) => insert.run(id, scope, priority, now, now, now);
  const top = async (scope?: string) => {
    const brief = await rpc("get_brief", { scope });
    return brief.top.map((task: { id: string }) => task.id);
  };

  add("T-003", "work", "urgent");
  add("T-001", "work", "urgent");
  add("T-002", "work", "urgent");
  assert.deepEqual(await top("personal"), []);

  add("T-004", "personal", "high");
  add("T-005", "personal", "low");
  assert.deepEqual(await top("personal"), ["T-004"]);

  add("T-006", "personal", "urgent");
  add("T-007", "personal", "high");
  add("T-008", "personal", "high");
  assert.deepEqual(await top("personal"), ["T-006", "T-004", "T-007"]);
  const global = ["T-001", "T-002", "T-003"];
  assert.deepEqual(await top(), global);
  assert.deepEqual(await top("all"), global);
  assert.deepEqual(await top("work"), global);

  sql.exec("UPDATE tasks SET scope = CASE scope WHEN 'work' THEN 'personal' ELSE 'work' END");
  assert.deepEqual(await top("work"), ["T-006", "T-004", "T-007"]);
});
