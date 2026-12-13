import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function fixture(t: TestContext) {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  const { request, session } = await moneyWorker(t, db, sql);
  const add = sql.prepare(
    `INSERT INTO raw_items(source_key, source_type, container, thread_id, item_timestamp, modified_token, payload_json, fetched_at)
     VALUES (?, 'calendar', ?, ?, ?, 'fixture', ?, 'now')`,
  );
  function event(key: string, day: string, series: string | null, ids: string[], extra = {}, calendar = "primary") {
    const start = `${day}T12:00:00Z`;
    add.run(
      key,
      calendar,
      series,
      start,
      JSON.stringify({
        title: "Project standup",
        status: "confirmed",
        start,
        attached_doc_ids: ids,
        ...extra,
      }),
    );
  }
  function doc(id: string, markdown = "# TAB: Notes\n\nUnrelated", title = "Notes by Gemini") {
    sql
      .prepare(`INSERT INTO transcripts(file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at)
      VALUES (?, ?, 'now', ?, 'summary: Never show a generated transcript summary', 'extracted', 'now')`)
      .run(id, title, markdown);
  }
  async function get(key: string) {
    const url = `https://app.invalid/api/agenda-notes?${new URLSearchParams({ event: key })}`;
    const result = await request(new Request(url, { headers: { Cookie: `wb_session=${session}` } }));
    assert.equal(result.status, 200);
    return (await result.json()).notes;
  }
  return { sql, event, doc, get, request };
}

test("agenda uses the exact occurrence or its own series and one note per occurrence", async (t) => {
  const { event, doc, get, request } = await fixture(t);
  assert.equal(
    (await request(new Request("https://app.invalid/api/agenda-notes?event=calendar:primary:next"))).status,
    401,
  );
  event("calendar:primary:next", "2025-05-03", "alpha", []);
  event("calendar:primary:one", "2025-05-01", "alpha", ["full"]);
  event("calendar:primary:two", "2025-05-02", "alpha", ["long", "short"]);
  event("calendar:primary:unrelated", "2025-05-01", "beta", ["beta"]);
  event("calendar:other:wrong", "2025-05-02", "alpha", ["other"], {}, "other");
  event("calendar:primary:later", "2025-05-04", "alpha", ["later"]);
  doc(
    "full",
    "# TAB: Quick Notes\n\n---\n\n# TAB: Full notes\n\nFull body\n\n---\n\n# TAB: Transcript\n\nPrivate dialogue",
  );
  doc("long", "# TAB: Full Notes\n\nSecondary");
  doc("short", "# TAB: 📝 Quick notes\n\nBrief body\n\n---\n\n# TAB: Other\n\nUnrelated");
  for (const id of ["beta", "other", "later"]) doc(id);
  assert.deepEqual(await get("calendar:primary:next"), [
    { kind: "quick", date: "2025-05-02", link: "https://docs.google.com/document/d/short", body: "Brief body" },
    { kind: "full", date: "2025-05-01", link: "https://docs.google.com/document/d/full", body: "Full body" },
  ]);
  assert.deepEqual(await get("Project standup"), []);
});

test("agenda rejects ambiguous docs, orphaned metadata, old calendars and transcript-only sources", async (t) => {
  const { sql, event, doc, get } = await fixture(t);
  event("calendar:primary:single", "2025-05-03", null, ["single"]);
  event("calendar:primary:old", "2025-05-01", null, ["unrelated"]);
  doc("single", "# TAB: Notes\n\nFull note");
  doc("unrelated");
  assert.deepEqual(await get("calendar:primary:single"), [
    { kind: "full", date: "2025-05-03", link: "https://docs.google.com/document/d/single", body: "Full note" },
  ]);
  sql.exec("INSERT INTO sync_state(key,value) VALUES('calendar_epoch','new')");
  assert.deepEqual(await get("calendar:primary:single"), []);
  const key = "calendar@new:primary:next";
  event(key, "2025-05-03", "series", ["shared", "dialogue", "wrongDay", "wrongIsoDay", "imitated"], {
    attached_docs: ["legacy"],
  });
  event("calendar@new:primary:older", "2025-05-01", "series", ["shared"]);
  event("calendar@new:primary:cancelled", "2025-05-01", "series", ["cancelled"], { status: "cancelled" });
  event("calendar@new:primary:declined", "2025-05-01", "series", ["declined"], { my_rsvp: "declined" });
  for (const id of ["legacy", "shared", "cancelled", "declined"]) doc(id);
  doc("dialogue", "# TAB: Transcript\n\nRaw dialogue");
  doc("imitated", "# TAB: Transcript\n\nSpeaker One\n# TAB: Notes\nSpeaker Two");
  doc("wrongIsoDay", "# TAB: Notes\n\nOld", "Project standup – 2025-02-05");
  doc("wrongDay", "# TAB: Notes\n\nOld", "Project standup – 2025/02/05");
  assert.deepEqual(await get(key), []);
});
