import assert from "node:assert/strict";
import { test } from "node:test";
import type { MeetingMemory } from "../../shared/types.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

function ids(result: { meetings: MeetingMemory[] }) {
  return result.meetings.map((m) => m.file_id);
}

test("MCP and web find older meeting evidence across pages before limiting results", async (t) => {
  const { sql, db } = workspace();
  const { rpc, request, session } = await moneyWorker(t, db, sql);
  const insert = sql.prepare(
    `INSERT INTO transcripts (file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at)
     VALUES (?, ?, ?, '', ?, ?, 'now')`,
  );
  for (let i = 0; i < 240; i++) {
    insert.run(
      `a-${i.toString().padStart(3, "0")}`,
      "Release",
      "2026-02-01",
      "meeting_date: 2026-02-01\nsummary: Routine update",
      "extracted",
    );
  }
  insert.run(
    "z-old",
    "Release plan",
    "2026-01-01",
    "meeting_date: 2026-01-01\ndecisions:\n  - Adopt Zephyr",
    "extracted",
  );
  insert.run("z-skip", "Zephyr", "2026-02-02", "summary: Zephyr", "auto_skipped");
  insert.run("z-empty", "Zephyr", "2026-02-02", "", "extracted");
  const query = "zephyr";
  assert.deepEqual(ids(await rpc("search_meetings", { query })), ["z-old"]);
  assert.deepEqual(ids(await rpc("get_context", { query })), ["z-old"]);
  const res = await request(
    new Request(`https://app.invalid/api/meetings?q=${query}`, { headers: { Cookie: `wb_session=${session}` } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(ids(await res.json()), ["z-old"]);
  const ranked = { query: "release zephyr", limit: 1 };
  assert.deepEqual(ids(await rpc("search_meetings", ranked)), ["z-old"]);
  assert.deepEqual(ids(await rpc("search_meetings", { ...ranked, since: "2026-01-01" })), ["z-old"]);
  assert.deepEqual(ids(await rpc("search_meetings", { query, since: "2026-01-02" })), []);
  assert.deepEqual(ids(await rpc("search_meetings", { limit: 2 })), ["a-000", "a-001"]);
  assert.equal(ids(await rpc("search_meetings", { query: "release", limit: 50 })).length, 50);
});

test("later pages compete on title hits and date; equally ranked meetings retain stable order", async (t) => {
  const { sql, db } = workspace();
  const { rpc } = await moneyWorker(t, db, sql);
  const insert = sql.prepare(
    `INSERT INTO transcripts (file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at)
     VALUES (?, ?, ?, '', ?, 'extracted', 'now')`,
  );
  for (let i = 0; i < 120; i++) {
    insert.run(`a-${i}`, "Routine", "2026-03-01", "summary: Cobalt");
  }
  insert.run("z-b", "Cobalt", "2026-02-01", "meeting_date: 2026-02-01");
  insert.run("z-a", "Cobalt", "2026-02-01", "meeting_date: 2026-02-01");
  insert.run("z-c", "Cobalt", "2026-02-02", "meeting_date: 2026-02-02");
  assert.deepEqual(ids(await rpc("search_meetings", { query: "cobalt", limit: 3 })), ["z-c", "z-a", "z-b"]);
});
