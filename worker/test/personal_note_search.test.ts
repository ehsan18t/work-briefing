import assert from "node:assert/strict";
import { test } from "node:test";
import { listPersonalNotes } from "../src/personal_notes.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

function fixture() {
  const { db, sql } = workspace();
  const insert = sql.prepare(
    "INSERT INTO personal_notes (id, title, body, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, 'then', ?)",
  );
  // More than two pages per pin state; every page boundary splits a timestamp tie.
  for (let i = 100; i < 600; i++) {
    insert.run(`P-${i}`, "Routine", "Mentions P-001 and P-002", i % 2, "2026-01-01");
  }
  insert.run("P-001", "ÉCOLE", "বাংলা pinned", 1, "2024-01-01");
  insert.run("P-002", "ÉCOLE", "বাংলা ordinary", 0, "2023-01-01");
  return { db, sql };
}

function ids(notes: { id: string }[]) {
  return notes.map((n) => n.id);
}

test("older pinned and unpinned notes are reachable via MCP and REST by ID and text", async (t) => {
  const { db, sql } = fixture();
  const { rpc, request, session } = await moneyWorker(t, db, sql);
  async function search(query: string, pinned = false) {
    const mcp = await rpc("list_personal_notes", { query, pinned_only: pinned });
    const params = new URLSearchParams({ q: query, pinned: pinned ? "1" : "0" });
    const res = await request(
      new Request(`https://app.invalid/api/personal-notes?${params}`, { headers: { Cookie: `wb_session=${session}` } }),
    );
    assert.equal(res.status, 200);
    const notes = ids((await res.json()).notes);
    assert.deepEqual(notes, ids(mcp.personal_notes));
    return notes;
  }
  for (const id of ["P-001", "P-002"]) {
    const result = await search(` ${id.toLowerCase()} `);
    assert.equal(result.length, 100);
    assert.equal(result[0], id);
    assert.equal(new Set(result).size, 100);
    assert.deepEqual(ids(await listPersonalNotes(db, { q: id, limit: 1 })), [id]);
  }
  assert.equal((await search("P-001", true))[0], "P-001");
  assert.ok(!(await search("P-002", true)).includes("P-002"));
  assert.deepEqual(await search("বাংলা  école"), ["P-001", "P-002"]);
  assert.deepEqual(await search("école pinned", true), ["P-001"]);
  assert.deepEqual(await search("ordinary বাংলা"), ["P-002"]);
  assert.deepEqual(await search("ordinary বাংলা", true), []);
  assert.deepEqual(await search("not present"), []);
});

test("note search keeps deterministic limits, avoids duplicate exact IDs, and reads blank queries once", async (t) => {
  const { db, sql } = fixture();
  const reads = t.mock.method(db, "all");
  assert.deepEqual(ids(await listPersonalNotes(db, { q: "  ", limit: 2 })), ["P-599", "P-597"]);
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(ids(await listPersonalNotes(db, { q: "P-002", limit: 1 })), ["P-002"]);
  assert.equal(reads.mock.callCount(), 1);
  const capped = await listPersonalNotes(db, { q: "routine", limit: 300 });
  assert.equal(capped.length, 200);
  assert.equal(new Set(ids(capped)).size, 200);
  assert.equal(capped.at(-1)?.id, "P-201");
  sql.exec("UPDATE personal_notes SET body = 'reference P-599' WHERE id = 'P-598'");
  assert.deepEqual(ids(await listPersonalNotes(db, { q: "p-599" })), ["P-599", "P-598"]);
  assert.deepEqual(ids(await listPersonalNotes(db, { q: "p-599", pinnedOnly: true })), ["P-599"]);
});
