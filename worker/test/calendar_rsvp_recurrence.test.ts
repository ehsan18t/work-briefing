import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { moneyWorker, workspace } from "./money_fixture.ts";

const id = "T-001";
const start = "2040-02-01T20:45:00Z";
const planned = "2040-01-31";
const notes = "- [x] Read agenda";

async function invitation(t: TestContext, repeat = "") {
  const { db, sql } = workspace();
  const { mcp, rpc, request, session } = await moneyWorker(t, db, sql);
  sql
    .prepare(
      `INSERT INTO raw_items(source_key,source_type,thread_id,item_timestamp,modified_token,payload_json,fetched_at)
     VALUES('calendar:occurrence','calendar','series',?,'version',?,'2040-01-30')`,
    )
    .run(start, JSON.stringify({ title: "Standup", start, my_rsvp: "needsAction" }));
  sql
    .prepare(
      `INSERT INTO tasks(id,title,kind,source_id,due_date,planned_date,notes,repeat_rule,facts_json,created_at,updated_at)
     VALUES(?,'Standup','rsvp','rsvp:series',?,?,?,?, '{"series":true,"token":"standup"}','2040-01-30','2040-01-30')`,
    )
    .run(id, start, planned, notes, repeat);
  const task = () => sql.prepare("SELECT * FROM tasks WHERE id=?").get(id);
  const event = () => sql.prepare("SELECT * FROM raw_items").all();
  const history = () =>
    sql.prepare("SELECT actor, action, changes_json FROM task_history WHERE task_id=? ORDER BY rowid").all(id);
  const web = (method: string, data: object, suffix = "") =>
    request(
      new Request(`https://app.invalid/api/tasks/${id}${suffix}`, {
        method,
        headers: {
          Cookie: `wb_session=${session}`,
          "Content-Type": "application/json",
          "X-Requested-With": "briefing",
        },
        body: JSON.stringify(data),
      }),
    );
  return { mcp, rpc, web, task, event, history };
}

test("an RSVP rejects task recurrence without applying other fields; planning and completion still work", async (t) => {
  const { mcp, rpc, web, task, event, history } = await invitation(t);
  const before = task();
  const source = event();
  const edit = await mcp("tools/call", {
    name: "edit_task",
    arguments: { id, revision: 1, repeat_rule: "weekly", notes: "Partial edit" },
  });
  assert.equal(edit.isError, true);
  assert.equal(JSON.parse(edit.content[0].text).error, "invalid");
  const response = await web("PATCH", { revision: 1, repeat_rule: "daily", planned_date: null });
  assert.equal(response.status, 422);
  assert.equal((await response.json()).error, "invalid");
  assert.deepEqual(task(), before);
  assert.deepEqual(history(), []);

  await rpc("edit_task", { id, revision: 1, planned_date: "2040-01-30" });
  const { task: done } = await rpc("complete_task", { id, revision: 2 });
  assert.equal(done.status, "completed");
  assert.equal(done.due_date, start);
  assert.equal(done.planned_date, "2040-01-30");
  assert.deepEqual(
    history().map((row) => row.action),
    ["edit", "complete"],
  );
  assert.deepEqual(event(), source);
});

test("legacy RSVP rules are inert on both completion paths and can be explicitly cleared", async (t) => {
  const { rpc, web, task, event, history } = await invitation(t, "weekly");
  const source = event();
  const { task: initial } = await rpc("get_task", { id });
  assert.equal(initial.repeat_rule, "");
  const response = await web("POST", { revision: 1, outcome: "Seen" }, "/complete");
  assert.equal(response.status, 200);
  const { task: done } = await response.json();
  assert.equal(done.status, "completed");
  assert.equal(done.repeat_rule, "");
  assert.equal(done.due_date, start);
  assert.equal(done.planned_date, planned);
  assert.equal(done.notes, notes);
  assert.equal(task()?.closed_token, "standup");
  assert.equal(task()?.closed_by, "me");
  assert.equal(task()?.repeat_rule, "weekly");
  assert.equal(history()[0]?.actor, "web");
  assert.deepEqual(JSON.parse(String(history()[0]?.changes_json)), { outcome: "Seen" });
  await rpc("reopen_task", { id, revision: 2 });
  const { task: closed } = await rpc("complete_task", { id, revision: 3 });
  assert.equal(closed.status, "completed");
  assert.equal(closed.due_date, start);
  assert.equal(closed.planned_date, planned);
  assert.equal(closed.notes, notes);
  assert.equal((await web("PATCH", { revision: 4, repeat_rule: null })).status, 200);
  assert.equal(task()?.repeat_rule, "");
  assert.deepEqual(
    history().map((row) => row.action),
    ["complete", "reopen", "complete", "edit"],
  );
  assert.deepEqual(event(), source);
});

test("ordinary recurring tasks still advance their deadline and reset the checklist", async (t) => {
  const { db, sql } = workspace();
  const { rpc } = await moneyWorker(t, db, sql);
  const { task } = await rpc("add_task", { title: "Meet", due_date: "2040-02-01", notes });
  await rpc("edit_task", { id: task.id, revision: task.revision, repeat_rule: "weekly" });
  const { task: next } = await rpc("complete_task", { id: task.id, revision: 2 });
  assert.equal(next.status, "open");
  assert.equal(next.due_date, "2040-02-08");
  assert.equal(next.repeat_rule, "weekly");
  assert.equal(next.notes, "- [ ] Read agenda");
  assert.equal(
    sql.prepare("SELECT action FROM task_history ORDER BY rowid DESC LIMIT 1").get()?.action,
    "complete_recurring",
  );
});
