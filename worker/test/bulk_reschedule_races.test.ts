import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { addTask } from "../src/tasks.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

const to_date = "2026-12-15";

async function setup(t: TestContext) {
  const { db, sql } = workspace();
  const { request, session, rpc } = await moneyWorker(t, db, sql);
  const add = (title: string, planned_date?: string) => addTask(db, { title, planned_date }, "web");
  const rest = (ids: string[]) =>
    request(
      new Request("https://app.invalid/api/tasks/reschedule", {
        method: "POST",
        headers: {
          Cookie: `wb_session=${session}`,
          "Content-Type": "application/json",
          "X-Requested-With": "briefing",
        },
        body: JSON.stringify({ ids, to_date }),
      }),
    );
  const history = () =>
    sql.prepare("SELECT task_id, actor, changes_json FROM task_history WHERE action = 'reschedule'").all();
  return { db, sql, add, rest, rpc, history };
}

for (const channel of ["REST", "MCP"]) {
  test(`${channel} moves and audits only unchanged eligible siblings, not stale or same-date rows`, async (t) => {
    const { db, sql, add, rest, rpc, history } = await setup(t);
    const valid = await add("Unplanned");
    const edited = await add("Edited");
    const closed = await add("Closed");
    const shifted = await add("Shifted", "2026-12-14");
    const same = await add("Already scheduled", to_date);
    const ids = [valid, edited, closed, shifted, same].map((task) => task.id);
    const untouched = () => sql.prepare("SELECT * FROM tasks WHERE id <> ? ORDER BY id").all(valid.id);
    let expected: ReturnType<typeof untouched> | undefined;
    const tx = db.tx;
    db.tx = (...args) => {
      db.tx = tx;
      // Simulate other writers after selection but before BEGIN; exercise each predicate independently.
      sql.prepare("UPDATE tasks SET notes = 'new', revision = revision + 1 WHERE id = ?").run(edited.id);
      sql.prepare("UPDATE tasks SET status = 'completed' WHERE id = ?").run(closed.id);
      sql.prepare("UPDATE tasks SET planned_date = '2026-12-17' WHERE id = ?").run(shifted.id);
      expected = untouched();
      return tx(...args);
    };
    const move = async () => {
      if (channel === "MCP") return rpc("bulk_reschedule", { ids, to_date });
      const response = await rest(ids);
      assert.equal(response.status, 200);
      return response.json();
    };
    const result = await move();
    assert.ok(expected);
    assert.deepEqual(untouched(), expected);
    assert.equal(result.count, 1);
    assert.equal(result.to_date, to_date);
    assert.deepEqual(
      result.moved.map((row: { id: string }) => row.id),
      [valid.id],
    );
    assert.equal(result.moved[0].planned_date, to_date);
    assert.equal(result.moved[0].revision, valid.revision + 1);
    assert.deepEqual(
      history().map((row) => ({ ...row })),
      [
        {
          task_id: valid.id,
          actor: channel === "REST" ? "web" : "bot",
          changes_json: JSON.stringify({ planned_date: to_date }),
        },
      ],
    );
    const retry = await rpc("bulk_reschedule", { ids: [valid.id, same.id], to_date });
    assert.deepEqual(retry, { count: 0, moved: [], to_date });
    assert.equal(history().length, 1);
  });
}

test("a failed history insert rolls back every reschedule in the batch", async (t) => {
  const { sql, add, rest, history } = await setup(t);
  const a = await add("First");
  const b = await add("Second");
  const tasks = () => sql.prepare("SELECT * FROM tasks ORDER BY id").all();
  const before = tasks();
  sql.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON task_history
    WHEN NEW.action = 'reschedule' AND EXISTS (SELECT 1 FROM task_history WHERE action = 'reschedule')
    BEGIN SELECT RAISE(ABORT, 'history unavailable'); END`);
  const response = await rest([a.id, b.id]);
  assert.equal(response.status, 500);
  assert.deepEqual(tasks(), before);
  assert.deepEqual(history(), []);
});
