import assert from "node:assert/strict";
import { test } from "node:test";
import { addChecklistItems } from "../../shared/checklist.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

test("append preserves prose, existing duplicates and checked state, including on replay", () => {
  const original = "Intro\r\n* [X] One\r\n- [ ] ONE\r\nClosing text";
  const batch = ["one", "  ", "Two", "- [ ] TWO", "* [x] two", "three"];
  const expected = `${original}\n- [ ] Two\n- [ ] three`;
  assert.equal(addChecklistItems(original, batch), expected);
  assert.equal(addChecklistItems(`${expected}\n`, batch), `${expected}\n`);
});

for (const transport of ["REST", "MCP"]) {
  test(`${transport} task and note creation and edits keep the first spelling and order within each batch`, async (t) => {
    const { db, sql } = workspace();
    const { request, rpc, session } = await moneyWorker(t, db, sql);
    async function write(path: string, tool: string, data: object, id?: string) {
      if (transport === "MCP") return rpc(tool, id ? { ...data, id } : data);
      const response = await request(
        new Request(`https://app.invalid/api/${path}${id ? `/${id}` : ""}`, {
          method: id ? "PATCH" : "POST",
          headers: {
            Cookie: `wb_session=${session}`,
            "Content-Type": "application/json",
            "X-Requested-With": "briefing",
          },
          body: JSON.stringify(data),
        }),
      );
      assert.ok(response.ok, await response.clone().text());
      return response.json();
    }

    const title = "Shopping";
    const body = "List\n* [X] Milk";
    const items = [" milk ", "* [x] Café", "Tea", "CAFÉ", "- [ ] tea"];
    const expected = `${body}\n- [ ] Café\n- [ ] Tea`;
    const { task } = await write("tasks", "add_task", { title, notes: body, checklist_items: items });
    const { note } = await write("personal-notes", "save_personal_note", { title, body, items });
    assert.equal(task.notes, expected);
    assert.equal(note.body, expected);

    const more = [...items, "Rice", "rice", "* [X] RICE"];
    const editedTask = await write(
      "tasks",
      "edit_task",
      { revision: task.revision, add_checklist_items: more },
      task.id,
    );
    const editedNote = await write(
      "personal-notes",
      "edit_personal_note",
      { revision: note.revision, add_items: more },
      note.id,
    );
    assert.equal(editedTask.task.notes, `${expected}\n- [ ] Rice`);
    assert.equal(editedNote.note.body, `${expected}\n- [ ] Rice`);
  });
}
