import assert from "node:assert/strict";
import { test } from "node:test";
import { search } from "../src/tasks.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

function fixture() {
  const { sql, db, settings } = workspace();
  const insert = sql.prepare(
    `INSERT INTO tasks (id, title, notes, project, scope, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'work', 'open', '2026-01-01', '2026-01-01')`,
  );
  function add(n: number, title: string, project = "General", notes = "") {
    insert.run(`T-${String(n).padStart(3, "0")}`, title, notes, project);
  }
  async function ids(q: string) {
    const { tasks } = await search(db, settings, { q });
    return tasks.map((task) => task.id).sort();
  }
  return { sql, db, add, ids };
}

test("strict long hits still need every short term, including when the long hit is deep in notes", async () => {
  const { add, ids } = fixture();
  const deep = `${"pad ".repeat(150)}invoice`;
  add(1, "Invoice");
  add(2, "QA invoice");
  add(3, "Invoice review", "QA");
  add(4, "AQA invoice");
  add(5, "QA report", "General", deep);
  add(6, "Report", "General", deep);
  add(7, "Invoice", "General", "QA report");
  assert.deepEqual(await ids("invoice qa"), ["T-002", "T-003", "T-005", "T-007"]);
  assert.deepEqual(await ids("r invoice qa"), ["T-003", "T-005", "T-007"]);
  assert.deepEqual(await ids("invoice"), ["T-001", "T-002", "T-003", "T-004", "T-005", "T-006", "T-007"]);
  assert.deepEqual(await ids("qa"), ["T-002", "T-003", "T-005"]);
  assert.deepEqual(await ids("T-006"), ["T-006"]);
});

test("REST and MCP skip strict windows missing a short term and continue to the next match", async (t) => {
  const { sql, db, add } = fixture();
  for (let i = 1; i <= 502; i++) add(i, "Invoice", i === 1 || i === 502 ? "QA" : "IT");
  const { request, rpc, session } = await moneyWorker(t, db, sql);
  for (const transport of ["REST", "MCP"]) {
    async function page(cursor?: string) {
      const params = new URLSearchParams({ q: "invoice qa", limit: "1" });
      if (cursor) params.set("cursor", cursor);
      return transport === "REST"
        ? (
            await request(
              new Request(`https://app.invalid/api/tasks?${params}`, {
                headers: { Cookie: `wb_session=${session}` },
              }),
            )
          ).json()
        : rpc("search_tasks", { query: "invoice qa", limit: 1, cursor });
    }
    const first = await page();
    assert.deepEqual(
      first.tasks.map((task: { id: string }) => task.id),
      ["T-001"],
    );
    assert.ok(first.next_cursor);
    const last = await page(first.next_cursor);
    assert.deepEqual(
      last.tasks.map((task: { id: string }) => task.id),
      ["T-502"],
    );
    assert.equal(last.next_cursor, null);
  }
});
