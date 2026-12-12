import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS } from "../src/settings.ts";
import { search } from "../src/tasks.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

function fixture() {
  const { sql, db } = workspace();
  const insert = sql.prepare(
    `INSERT INTO tasks (id, title, notes, project, scope, status, created_at, updated_at)
     VALUES (?, ?, ?, 'General', ?, ?, '2026-01-01', '2026-01-01')`,
  );
  function add(n: number, title: string, notes = "", scope = "work", status = "open") {
    const id = `T-${String(n).padStart(3, "0")}`;
    insert.run(id, title, notes, scope, status);
    return id;
  }
  return { sql, db, add };
}

test("REST and MCP exhaust tied strict, fuzzy and short-prefix matches across candidate windows", async (t) => {
  const { sql, db, add } = fixture();
  add(1, "Invoice", "", "personal");
  add(2, "Invoice", "", "work", "completed");
  const strict = Array.from({ length: 526 }, (_, i) => add(625 - i, "Invoice")).reverse();
  const fuzzy = Array.from({ length: 302 }, (_, i) => add(999 - i, "Invioce")).reverse();
  const { request, rpc, session } = await moneyWorker(t, db, sql);
  async function collect(query: string, sizes: number[], transport: string) {
    const ids: string[] = [];
    let cursor: string | undefined;
    let i = 0;
    do {
      const limit = sizes[i++ % sizes.length] as number;
      const params = new URLSearchParams({ q: query, limit: String(limit), scope: "work" });
      if (cursor) params.set("cursor", cursor);
      const page: { tasks: { id: string }[]; next_cursor: string | null } =
        transport === "MCP"
          ? await rpc("search_tasks", { query, scope: "work", limit, cursor })
          : await (
              await request(
                new Request(`https://app.invalid/api/tasks?${params}`, {
                  headers: { Cookie: `wb_session=${session}` },
                }),
              )
            ).json();
      assert.ok(page.tasks.length > 0 && page.tasks.length <= limit);
      if (page.next_cursor !== null) assert.equal(page.tasks.length, limit);
      ids.push(...page.tasks.map((task) => task.id));
      assert.ok(ids.length <= strict.length + fuzzy.length);
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    return ids;
  }
  for (const query of ["invoice", "in"]) {
    const ids = await collect(query, [500, 26, 151], "REST");
    assert.deepEqual(await collect(query, [93, 57, 100], "MCP"), ids);
    assert.deepEqual(ids.slice().sort(), [...strict, ...fuzzy]);
    assert.deepEqual(
      ids.filter((id) => strict.includes(id)),
      strict,
    );
    assert.deepEqual(
      ids.filter((id) => fuzzy.includes(id)),
      fuzzy,
    );
  }
});

test("an exact ID in a later window is promoted once; deep strict hits retain the score floor", async () => {
  const { db, add } = fixture();
  const matches = Array.from({ length: 301 }, (_, i) => add(100 + i, "T400"));
  const deep = add(401, "Other", `${"pad ".repeat(150)}T400`);
  const first = await search(db, DEFAULTS, { q: "T400", limit: 1 });
  assert.equal(first.tasks[0]?.id, "T-400");
  assert.equal(first.next_cursor, "1");
  const rest = await search(db, DEFAULTS, { q: "T400", limit: 500, cursor: first.next_cursor });
  assert.deepEqual(
    rest.tasks.map((task) => task.id),
    [...matches.slice(0, -1), deep],
  );
  assert.equal(rest.next_cursor, null);
});

test("look past nonmatching gram windows and stop on a full final page", async () => {
  const { db, add } = fixture();
  add(1, "Invoice");
  for (let i = 2; i <= 511; i++) add(i, "Invo Invo Invo Invo Invo ice");
  add(512, `Invioce ${"other ".repeat(80)}`);
  const first = await search(db, DEFAULTS, { q: "invoice", limit: 1 });
  assert.deepEqual(
    first.tasks.map((t) => t.id),
    ["T-001"],
  );
  assert.ok(first.next_cursor);
  const last = await search(db, DEFAULTS, { q: "invoice", limit: 1, cursor: first.next_cursor });
  assert.deepEqual(
    last.tasks.map((t) => t.id),
    ["T-512"],
  );
  assert.equal(last.next_cursor, null);
});

test("reject malformed or oversized text continuation tokens", async () => {
  const { db } = fixture();
  for (const cursor of ["1:", "0:1", "-1:4", "2:500", "999999999999999999:0", "100001"]) {
    await assert.rejects(search(db, DEFAULTS, { q: "invoice", cursor }), /Unknown cursor/);
  }
});
