import assert from "node:assert/strict";
import { test } from "node:test";
import type { MeetingMemory } from "../../shared/types.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

function dates(result: { meetings: MeetingMemory[] }) {
  return result.meetings.map((m) => [m.file_id, m.date]);
}

test("meeting search uses inclusive occurrence days before limiting blank and ranked queries", async (t) => {
  const { sql, db } = workspace();
  const { rpc, request, session } = await moneyWorker(t, db, sql);
  const insert = sql.prepare(
    `INSERT INTO transcripts (file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at)
     VALUES (?, ?, ?, '', ?, 'extracted', 'now')`,
  );
  for (let i = 0; i < 121; i++) {
    insert.run(`a-${i}`, "Amber", "2028-02-08", "meeting_date: 2025-11-23");
  }
  insert.run("b", "Amber – 2027/02/01", "2027-02-10", "meeting_date: 2025-12-29");
  insert.run("z1", "Amber", "2025-01-01", 'meeting_date: "2026-01-01" # inclusive');
  insert.run("z2", "Amber – 2026/01/03 11:00", "2025-02-01", "meeting_title: Amber\nmeeting_date: null");
  insert.run("z3", "Amber", "2025-04-01", "meeting_date: '2026-01-03'");
  const expected = [
    ["z2", "2026-01-03"],
    ["z3", "2026-01-03"],
    ["z1", "2026-01-01"],
  ];
  for (const query of ["", "Amber"]) {
    const opts = { query, since: "2026-01-01", limit: 3 };
    assert.deepEqual(dates(await rpc("search_meetings", opts)), expected);
    assert.deepEqual(dates(await rpc("search_meetings", { query, limit: 2 })), expected.slice(0, 2));
    const res = await request(
      new Request(`https://app.invalid/api/meetings?q=${query}&since=2026-01-01&limit=3`, {
        headers: { Cookie: `wb_session=${session}` },
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(dates(await res.json()), expected);
  }
  assert.deepEqual(dates(await rpc("get_context", { query: "Amber" })).slice(0, 3), expected);
});

test("unknown meeting dates are searchable but never inferred from edits, mentions or malformed dates", async (t) => {
  const { sql, db } = workspace();
  const { rpc } = await moneyWorker(t, db, sql);
  const insert = sql.prepare(
    `INSERT INTO transcripts (file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at)
     VALUES (?, ?, '2029-01-01', '', ?, 'extracted', 'now')`,
  );
  insert.run("a", "Copper", "meeting_title: Copper 2028/01/01\nsummary: See 2028/01/02");
  insert.run("b", "Copper", "meeting_date: 2026-02-29");
  insert.run("c", "Copper – 2027/02/29", "summary: not a leap year");
  insert.run("d", "Copper 2028/02/29 – 2028/03/01", "summary: range");
  insert.run("e", "Copper", "meeting_date: 2028-01-02T23:00:00Z");
  insert.run("f", "Copper – 2028/02/29", "summary: leap day");
  insert.run("g", "Copper – 2028/03/03", "meeting_date: 2028-13-45");
  for (const query of ["", "Copper"]) {
    assert.deepEqual(dates(await rpc("search_meetings", { query })), [
      ["f", "2028-02-29"],
      ["a", ""],
      ["b", ""],
      ["c", ""],
      ["d", ""],
      ["e", ""],
      ["g", ""],
    ]);
    assert.deepEqual(dates(await rpc("search_meetings", { query, since: "2028-02-29" })), [["f", "2028-02-29"]]);
    assert.deepEqual(dates(await rpc("search_meetings", { query, since: "2028-03-01" })), []);
  }
});
