import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS } from "../src/settings.ts";
import { search } from "../src/tasks.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

function tasks(count: number) {
  const { sql, db } = workspace();
  const insert = sql.prepare(
    `INSERT INTO tasks (id, title, notes, project, status, created_at, updated_at, last_activity)
     VALUES (?, 'Invoice', '', 'General', 'open', '2026-01-01', '2026-01-01', '2026-01-01')`,
  );
  for (let i = 1; i <= count; i++) insert.run(`T-${String(i).padStart(3, "0")}`);
  return { sql, db };
}

test("REST and MCP round fractional page sizes down and accept their own cursors for listings and fuzzy search", async (t) => {
  const { sql, db } = tasks(5);
  const { request, rpc, session } = await moneyWorker(t, db, sql);
  for (const query of ["", "invoce"]) {
    for (const transport of ["REST", "MCP"]) {
      const ids: string[] = [];
      let cursor: string | undefined;
      for (const expected of ["2", "4", null]) {
        const params = new URLSearchParams({ q: query, limit: "2.75" });
        if (cursor) params.set("cursor", cursor);
        const page: { tasks: { id: string }[]; next_cursor: string | null } =
          transport === "MCP"
            ? await rpc("search_tasks", { query, limit: 2.75, cursor })
            : await (
                await request(
                  new Request(`https://app.invalid/api/tasks?${params}`, {
                    headers: { Cookie: `wb_session=${session}` },
                  }),
                )
              ).json();
        assert.equal(page.next_cursor, expected);
        assert.equal(page.tasks.length, expected ? 2 : 1);
        ids.push(...page.tasks.map((task) => task.id));
        cursor = page.next_cursor ?? undefined;
      }
      assert.deepEqual(ids.sort(), ["T-001", "T-002", "T-003", "T-004", "T-005"]);
    }
  }
});

test("shared task page sizing keeps the default and bounds; MCP retains its smaller cap", async (t) => {
  const { sql, db } = tasks(501);
  const { rpc } = await moneyWorker(t, db, sql);
  for (const [limit, size] of [
    [0.5, 1],
    [-3, 1],
    [3, 3],
    [501.5, 500],
    [Number.NaN, 200],
    [Infinity, 500],
    [undefined, 200],
  ] as const) {
    const page = await search(db, DEFAULTS, { limit });
    assert.equal(page.tasks.length, size);
    assert.equal(page.next_cursor, String(size));
  }
  const capped = await rpc("search_tasks", { limit: 105.5 });
  assert.equal(capped.tasks.length, 100);
  assert.equal(capped.next_cursor, "100");
});
