import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { addTask } from "../src/tasks.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

const to_date = "2026-12-15";

async function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-14T08:00:00Z") });
  const { db, sql } = workspace();
  const { request, session, mcp } = await moneyWorker(t, db, sql);
  const today = { planned_date: "2026-12-14" };
  const low = await addTask(db, { ...today, title: "Docs", priority: "low" }, "web");
  const medium = await addTask(db, { ...today, title: "Shop", priority: "medium", scope: "personal" }, "web");
  const high = await addTask(db, { ...today, title: "Calls", priority: "high", due_date: "2026-12-14" }, "web");
  const urgent = await addTask(db, { ...today, title: "Repair", priority: "urgent" }, "web");
  const rest = (args: object) =>
    request(
      new Request("https://app.invalid/api/tasks/reschedule", {
        method: "POST",
        headers: {
          Cookie: `wb_session=${session}`,
          "Content-Type": "application/json",
          "X-Requested-With": "briefing",
        },
        body: JSON.stringify({ to_date, ...args }),
      }),
    );
  const tool = (args: object) => mcp("tools/call", { name: "bulk_reschedule", arguments: { to_date, ...args } });
  return { sql, rest, tool, low, medium, high, urgent };
}

test("REST and MCP reject malformed filters without changing tasks or their history", async (t) => {
  const { sql, rest, tool } = await setup(t);
  const snapshot = () => [
    sql.prepare("SELECT * FROM tasks ORDER BY id").all(),
    sql.prepare("SELECT * FROM task_history ORDER BY rowid").all(),
  ];
  const before = snapshot();
  for (const field of ["scope", "max_priority", "include_due"]) {
    for (const value of [null, "", "  ", 0, [], {}, field === "include_due" ? "false" : false, "unknown"]) {
      const args = { [field]: value };
      const response = await rest(args);
      assert.equal(response.status, 422);
      const error = await response.json();
      assert.equal(error.error, "invalid");
      assert.ok(error.message.startsWith(field));
      const result = await tool(args);
      assert.equal(result.isError, true);
      assert.deepEqual(JSON.parse(result.content[0].text), error);
    }
  }
  assert.deepEqual(snapshot(), before);
});

test("REST keeps default scope and priority, protects earlier deadlines and permits explicit inclusion", async (t) => {
  const { rest, low, medium, high, urgent } = await setup(t);
  const move = async (args: object) => {
    const res = await rest(args);
    assert.equal(res.status, 200);
    return (await res.json()).moved.map((task: { id: string }) => task.id).sort();
  };
  assert.deepEqual(await move({}), [low.id, medium.id].sort());
  assert.deepEqual(await move({ scope: "all", max_priority: "urgent", include_due: false }), [urgent.id]);
  assert.deepEqual(await move({ scope: " Work ", max_priority: " HIGH ", include_due: true }), [high.id]);
});

test("MCP honors scope and priority, empty IDs and explicit ID selection", async (t) => {
  const { tool, low, medium, urgent } = await setup(t);
  const move = async (args: object) => {
    const result = await tool(args);
    assert.equal(result.isError, false);
    return result.structuredContent.moved.map((task: { id: string }) => task.id);
  };
  assert.deepEqual(await move({ ids: [] }), []);
  assert.deepEqual(await move({ scope: "personal", max_priority: "low" }), []);
  assert.deepEqual(await move({ scope: "personal", max_priority: "medium" }), [medium.id]);
  assert.deepEqual(await move({ ids: [urgent.id.toLowerCase()] }), [urgent.id]);
  assert.deepEqual(await move({}), [low.id]);
});
