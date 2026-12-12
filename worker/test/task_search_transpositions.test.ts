import assert from "node:assert/strict";
import { test } from "node:test";
import { search } from "../src/tasks.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

function fixture() {
  const { db, settings, sql } = workspace();
  const insert = sql.prepare(
    `INSERT INTO tasks (id, title, notes, project, scope, status, created_at, updated_at)
     VALUES (?, ?, ?, 'General', 'work', 'open', '2026-01-01', '2026-01-01')`,
  );
  function add(n: number, title: string, notes = "") {
    const id = `T-${String(n).padStart(3, "0")}`;
    insert.run(id, title, notes);
    return id;
  }
  async function ids(q: string) {
    const { tasks } = await search(db, settings, { q });
    return tasks.map((task) => task.id);
  }
  return { db, sql, add, ids };
}

test("retrieve adjacent swaps that leave no common trigram but still require a scored match", async () => {
  const { add, ids } = fixture();
  const plan = add(1, "Plan");
  add(2, "Aquaplane");
  add(3, "Other", `${"pad ".repeat(150)}plan`);
  const start = add(4, "Start");
  const budget = add(5, "Budget");
  const book = add(6, "Book");
  for (const q of ["lpan", "paln", "plna"]) assert.deepEqual(await ids(q), [plan]);
  for (const q of ["satrt", "strat"]) assert.deepEqual(await ids(q), [start]);
  assert.deepEqual(await ids("bugdet"), [budget]);
  assert.deepEqual(await ids("obok"), [book]);
  assert.deepEqual(await ids("pln"), []);
});

test("REST and MCP preserve strict hits and paginate swapped candidates with short constraints", async (t) => {
  const { db, sql, add } = fixture();
  const strict = add(1, "Paln QA");
  add(2, "Plan");
  const swapped = Array.from({ length: 253 }, (_, i) => add(i + 3, "Plan QA"));
  const { request, rpc, session } = await moneyWorker(t, db, sql);
  for (const transport of ["REST", "MCP"]) {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const params = new URLSearchParams({ q: "paln qa", limit: "100" });
      if (cursor) params.set("cursor", cursor);
      const page: { tasks: { id: string }[]; next_cursor: string | null } =
        transport === "REST"
          ? await (
              await request(
                new Request(`https://app.invalid/api/tasks?${params}`, {
                  headers: { Cookie: `wb_session=${session}` },
                }),
              )
            ).json()
          : await rpc("search_tasks", { query: "paln qa", limit: 100, cursor });
      assert.ok(page.tasks.length > 0 && page.tasks.length <= 100);
      ids.push(...page.tasks.map((task) => task.id));
      assert.ok(ids.length <= swapped.length + 1);
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    assert.deepEqual(ids, [strict, ...swapped]);
  }
});
