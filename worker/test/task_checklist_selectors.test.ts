import assert from "node:assert/strict";
import { test } from "node:test";
import { moneyWorker, workspace } from "./money_fixture.ts";

const id = "T-001";
const notes = "List\r\n- [ ] Pay rent\r\n- [ ] Pay\r\n* [X] Call\r\n- [ ] Call";

for (const channel of ["REST", "MCP"]) {
  test(`${channel}: checklist selectors are atomic, exact-first, ordered and revision guarded`, async (t) => {
    const { db, sql } = workspace();
    const { mcp, request, session } = await moneyWorker(t, db, sql);
    sql
      .prepare("INSERT INTO tasks(id,title,notes,created_at,updated_at) VALUES(?,'Test',?,'then','then')")
      .run(id, notes);
    const task = () => sql.prepare("SELECT * FROM tasks WHERE id=?").get(id);
    const history = () => sql.prepare("SELECT changes_json FROM task_history WHERE task_id=? ORDER BY rowid").all(id);
    async function edit(data: object, status = 200) {
      if (channel === "MCP") {
        const result = await mcp("tools/call", { name: "edit_task", arguments: { id, ...data } });
        assert.equal(result.isError, status !== 200, JSON.stringify(result.content));
        return result.isError ? JSON.parse(result.content[0].text) : result.structuredContent;
      }
      const response = await request(
        new Request(`https://app.invalid/api/tasks/${id}`, {
          method: "PATCH",
          headers: {
            Cookie: `wb_session=${session}`,
            "Content-Type": "application/json",
            "X-Requested-With": "briefing",
          },
          body: JSON.stringify(data),
        }),
      );
      assert.equal(response.status, status);
      return response.json();
    }

    const before = task();
    for (const [item, message] of [
      [-1, /index/i],
      [5, /index/i],
      [0.5, /index/i],
      [" ", /text/i],
      ["absent", /not found/i],
      ["CALL", /ambiguous/i],
      ["pa", /ambiguous/i],
      ["rent", /ambiguous/i],
    ] as const) {
      const result = await edit(
        {
          revision: 1,
          title: "Partial",
          add_checklist_items: ["Rent car"],
          toggle_checklist_items: [{ item: 0 }, { item }],
        },
        422,
      );
      assert.equal(result.error, "invalid");
      assert.match(result.message, message);
      assert.deepEqual(task(), before);
      assert.deepEqual(history(), []);
    }
    const already = [{ item: 2, checked: true }];
    const unchanged = await edit({ revision: 1, toggle_checklist_items: already });
    assert.equal(unchanged.task.revision, 1);
    assert.deepEqual(task(), before);
    assert.deepEqual(history(), []);
    const result = await edit({
      revision: 1,
      append_notes: "- [ ] Read",
      add_checklist_items: ["File"],
      toggle_checklist_items: [
        { item: " PAY " },
        { item: "rent" },
        { item: 3, checked: true },
        { item: 3 },
        { item: "read" },
        { item: 5 },
      ],
    });
    assert.equal(result.task.notes, "List\n- [x] Pay rent\n- [x] Pay\n* [X] Call\n- [ ] Call\n- [x] Read\n- [x] File");
    assert.equal(result.task.revision, 2);
    const after = task();
    const stale = await edit({ revision: 1, toggle_checklist_items: already }, 409);
    assert.equal(stale.error, "conflict");
    assert.deepEqual(task(), after);
    assert.equal(history().length, 1);
    await edit({ revision: 2, title: "Rename", toggle_checklist_items: already });
    assert.deepEqual(JSON.parse(String(history()[1]?.changes_json)), { title: "Rename" });
  });
}
