import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { ContextBundle, MeetingContextBundle } from "../../shared/types.ts";
import { cleanMeetingTitle, parseNoteBlocks } from "../../web/src/features/context/markdown.ts";
import { getMeetingAlertContext } from "../src/context.ts";
import { DEFAULTS } from "../src/settings.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function fixture(t: TestContext) {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  const { request, session } = await moneyWorker(t, db, sql);

  const settings = structuredClone(DEFAULTS);
  settings.user.name = "Ehsan Khan";
  settings.projects = [
    {
      name: "Ensurily",
      shorthand: "ENS",
      keywords: [],
      chat_spaces: [],
      github_repos: [],
      jira_site: "",
      jira_email: "",
      jira_project_keys: ["ENS"],
      jira_handed_off_statuses: ["QA"],
    },
    {
      name: "Mohona",
      shorthand: "MOH",
      keywords: [],
      chat_spaces: [],
      github_repos: [],
      jira_site: "",
      jira_email: "",
      jira_project_keys: [],
      jira_handed_off_statuses: [],
    },
  ];
  sql
    .prepare("INSERT OR REPLACE INTO settings (id, version, data_json, updated_at) VALUES (1, 1, ?, 'now')")
    .run(JSON.stringify(settings));

  const addCal = sql.prepare(
    `INSERT INTO raw_items(source_key, source_type, container, thread_id, item_timestamp, modified_token, payload_json, fetched_at)
     VALUES (?, 'calendar', ?, ?, ?, 'fixture', ?, 'now')`,
  );
  function event(
    key: string,
    title: string,
    start: string,
    series: string | null,
    opts?: { ids?: string[]; docs?: string[]; status?: string; my_rsvp?: string; calendar?: string },
  ) {
    addCal.run(
      key,
      opts?.calendar ?? "primary",
      series,
      start,
      JSON.stringify({
        title,
        status: opts?.status ?? "confirmed",
        my_rsvp: opts?.my_rsvp ?? "accepted",
        start,
        ...(opts?.ids ? { attached_doc_ids: opts.ids } : {}),
        ...(opts?.docs ? { attached_docs: opts.docs } : {}),
      }),
    );
  }

  const addDoc = sql.prepare(
    `INSERT INTO transcripts(file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at)
     VALUES (?, ?, '2026-12-12T00:00:00Z', ?, ?, 'bundled', 'now')`,
  );
  function doc(id: string, title: string, yaml: string, markdown = "") {
    addDoc.run(id, title, markdown, yaml);
  }

  const addTask = sql.prepare(
    `INSERT INTO tasks(id, title, project, kind, source_id, status, requester, sources_json, created_at, updated_at, last_activity)
     VALUES (?, ?, ?, ?, ?, 'open', ?, ?, '2026-12-10T00:00:00Z', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
  );
  function task(
    id: string,
    title: string,
    project: string,
    opts?: { kind?: string; source_id?: string | null; requester?: string; sources?: string[] },
  ) {
    addTask.run(
      id,
      title,
      project,
      opts?.kind ?? "task",
      opts?.source_id ?? null,
      opts?.requester ?? "",
      JSON.stringify(opts?.sources ?? []),
    );
  }

  async function meetingContext(key: string): Promise<MeetingContextBundle> {
    const res = await request(
      new Request(`https://app.invalid/api/meeting-context?${new URLSearchParams({ event: key })}`, {
        headers: { Cookie: `wb_session=${session}` },
      }),
    );
    assert.equal(res.status, 200);
    return (await res.json()) as MeetingContextBundle;
  }

  async function topicContext(q: string): Promise<ContextBundle> {
    const res = await request(
      new Request(`https://app.invalid/api/context?${new URLSearchParams({ q })}`, {
        headers: { Cookie: `wb_session=${session}` },
      }),
    );
    assert.equal(res.status, 200);
    return (await res.json()) as ContextBundle;
  }

  return { db, sql, settings, event, doc, task, meetingContext, topicContext, request, session };
}

test("meeting context links split recurring series, pre-backfill rows, provenance tasks, and excludes RSVP noise", async (t) => {
  const { event, doc, task, meetingContext, request, session } = await fixture(t);

  assert.equal((await request(new Request("https://app.invalid/api/meeting-context?event=x"))).status, 401);
  assert.equal(
    (
      await request(
        new Request("https://app.invalid/api/meeting-context?event=missing", {
          headers: { Cookie: `wb_session=${session}` },
        }),
      )
    ).status,
    404,
  );

  // Upcoming occurrence + past split series occurrences (one with attached_doc_ids, one pre-backfill).
  event("calendar:primary:moh-next", "Project Mohona Standup", "2099-12-14T11:00:00Z", "mohseries_R20261207T110000", {
    ids: ["series-running-doc"],
    docs: ["Mohona Running Notes"],
    my_rsvp: "needsAction",
  });
  event("calendar:primary:moh-dec11", "Project Mohona Standup", "2026-12-11T11:00:00Z", "mohseries_R20261207T110000", {
    ids: ["doc-moh-11", "series-running-doc"],
    docs: ["Notes by Gemini", "Mohona Running Notes"],
  });
  // Older occurrence before recurrence split and before attached_doc_ids backfill.
  event("calendar:primary:moh-dec09", "Project Mohona Standup", "2026-12-09T11:00:00Z", "mohseries_R20261127T110000", {
    docs: ["Notes by Gemini"],
  });
  // Different series in same project.
  event("calendar:primary:moh-tp", "Project Mohona Touchpoint", "2026-12-11T12:00:00Z", "tpseries", {
    ids: ["doc-moh-tp"],
  });

  doc(
    "doc-moh-11",
    "Project Mohona Standup – 2026/12/11 16:58 GMT+06:00 – Notes by Gemini",
    [
      "meeting_date: '2026-12-11'",
      "summary: Reviewed PR 107 merge and WIF deployment.",
      "decisions:",
      "- Split WIF into code and DevOps tickets.",
      "open_questions:",
      "- How to verify WIF on UAT?",
    ].join("\n"),
    [
      "# TAB: Quick notes",
      "",
      "Please rate the new Quick notes tab by taking a short survey.",
      "",
      "## Project Mohona Standup",
      "",
      "Dec 11, 2026",
      "Ishmamur Rahman Mohona HR",
      "",
      "## Codebase Updates",
      "- Adib merged Mohona 107.",
      "",
      "## Next steps",
      "- [Adib Rahman] Push Mohona 104.",
      "",
      "---",
      "",
      "# TAB: Transcript",
      "Private dialogue never returned.",
    ].join("\n"),
  );
  doc(
    "doc-moh-09",
    "Project Mohona Standup – 2026/12/09 16:58 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-09'\nsummary: Discussed Google service accounts.",
    "# TAB: Quick notes\n\n## Service accounts\n- Keep only calendar and directory.",
  );
  doc(
    "doc-moh-tp",
    "Project Mohona Touchpoint – 2026/12/11 17:29 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-11'\nsummary: Client touchpoint progress.",
  );

  // Real commitment linked via transcript provenance + two calendar RSVP noise tasks.
  task("T-101", "Check all remaining flows", "MOH", { sources: ["transcript:doc-moh-11"], requester: "Ishmamur" });
  task("T-034", "Project Mohona Standup", "General", { kind: "rsvp", source_id: "rsvp:mohseries" });
  task("T-031", "Project Mohona - Written Updates", "General", { kind: "rsvp", source_id: "rsvp:written" });

  const ctx = await meetingContext("calendar:primary:moh-next");
  assert.equal(ctx.event.project, "MOH");
  assert.deepEqual(
    ctx.event.series_docs.map((d) => d.title),
    ["Mohona Running Notes"],
  );
  assert.deepEqual(
    ctx.series_meetings.map((m) => m.file_id),
    ["doc-moh-11", "doc-moh-09"],
  );
  assert.deepEqual(
    ctx.open_tasks.map((t) => t.id),
    ["T-101"],
  );
  // Boilerplate, repeated title/date header, and transcript tab are all stripped from note_tab.
  const firstNote = ctx.series_meetings[0]?.note_tab;
  assert.equal(firstNote?.kind, "quick");
  assert.ok(firstNote?.body.includes("## Codebase Updates"));
  assert.ok(!firstNote?.body.includes("short survey"));
  assert.ok(!firstNote?.body.includes("## Project Mohona Standup"));
  assert.ok(!firstNote?.body.includes("Private dialogue"));
});

test("topic meetings rank title matches over routine standups, expand project/S&T aliases, and use word boundaries", async (t) => {
  const { db, settings, event, doc, task, meetingContext, topicContext } = await fixture(t);

  event("calendar:primary:st-next", "ENS Show N Tell Dry Run", "2099-12-14T12:00:00Z", null);

  doc(
    "doc-standup-dec03",
    "ENS standup 🖥️ – 2026/12/03 15:12 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-03'\nsummary: Reviewed sprint updates and planned show and tell dry run for tomorrow.",
  );
  doc(
    "doc-standup-nov24",
    "ENS standup 🖥️ – 2026/11/24 15:15 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-11-24'\nsummary: Discussed expenses, consensus, and dry run show tell planning.",
  );
  doc(
    "doc-dryrun-1",
    "ENS Show n Tell Dry run 1 – 2026/12/04 19:38 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-04'\nsummary: Practiced Show & Tell slides.",
  );
  doc(
    "doc-demo-dryrun",
    "ENS - Demo Dry Run – 2026/12/11 15:30 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-11'\nsummary: Reviewed final demo flow.",
  );
  doc(
    "doc-st-r2",
    "Ensurily S&T Items review (Round-2) – 2026/12/10 20:30 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-10'\nsummary: Polished presentation items.",
  );
  doc(
    "doc-st-r1-a",
    "Ensurily S&T Items Review – 2026/12/09 20:18 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-09'\nsummary: Initial items review.",
  );
  doc(
    "doc-st-r1-b",
    "Ensurily S&T Items Review – 2026/12/09 20:18 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-09'\nsummary: Initial items review.\ndecisions:\n- Cut demo to 20s.",
  );
  doc(
    "doc-false-ens",
    "Quarterly Expenses Review – 2026/12/12 10:00 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-12'\nsummary: Running consensus checks on expenses.",
  );

  task("T-071", "Refine Show & Tell slides", "ENS", { sources: ["transcript:doc-st-r2"] });
  task("T-074", "Ping Mashrafie for Ensurily Show & Tell dry run", "ENS");
  task("T-900", "Unrelated Jira ticket", "ENS", { source_id: "jira:ENS-2231" });
  task("T-901", "ENS Show N Tell Dry Run", "General", { kind: "rsvp", source_id: "rsvp:st-next" });

  const ctx = await meetingContext("calendar:primary:st-next");
  // Routine ENS standups do not drown out actual Dry Run / S&T meetings, and duplicate Drive copy is collapsed.
  assert.deepEqual(
    ctx.meetings.map((m) => m.file_id),
    ["doc-dryrun-1", "doc-demo-dryrun", "doc-st-r2", "doc-st-r1-b"],
  );
  // Only Show & Tell / Dry Run tasks surface — no unrelated Jira backlog or RSVP noise.
  assert.deepEqual(
    ctx.open_tasks.map((t) => t.id),
    ["T-071", "T-074"],
  );

  // Free-text topic context also ranks title matches ahead of body-only standups and deduplicates timestamped copies.
  const free = await topicContext("ENS Show N Tell Dry Run");
  assert.deepEqual(
    free.meetings.slice(0, 4).map((m) => m.file_id),
    ["doc-dryrun-1", "doc-demo-dryrun", "doc-st-r2", "doc-st-r1-a"],
  );
  assert.ok(!free.meetings.some((m) => m.file_id === "doc-false-ens"));
  assert.ok(!free.open_tasks.some((t) => t.id === "T-901"));

  // Word-boundary check: "ENS" never matches "Expenses" / "consensus".
  const ensOnly = await topicContext("ENS");
  assert.ok(!ensOnly.meetings.some((m) => m.file_id === "doc-false-ens"));

  // Telegram meeting alerts exclude RSVP tasks and pick title-matched meeting over routine standup.
  const alert = await getMeetingAlertContext(db, "ENS Show N Tell Dry Run", settings);
  assert.ok(!alert.open_tasks.some((t) => t.id === "T-901"));
  assert.equal(alert.latest_meeting?.file_id, "doc-dryrun-1");
});

test("markdown note parser formats headings, speaker bullets, bold spans, and cleans Gemini titles", () => {
  assert.equal(
    cleanMeetingTitle("Project Mohona Standup – 2026/12/11 16:58 GMT+06:00 – Notes by Gemini"),
    "Project Mohona Standup",
  );
  const blocks = parseNoteBlocks(
    [
      "Overview paragraph with **emphasis**.",
      "",
      "## Next steps",
      "- [Adib Rahman] Push **Mohona 104** ([PR](https://github.com/org/repo/pull/104)).",
      "- Plain item",
    ].join("\n"),
  );
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0]?.kind, "paragraph");
  assert.equal(blocks[1]?.kind, "heading");
  assert.equal(blocks[2]?.kind, "list");
  if (blocks[2]?.kind === "list") {
    assert.equal(blocks[2].items[0]?.owner, "Adib Rahman");
    assert.ok(blocks[2].items[0]?.spans.some((s) => s.kind === "link" && s.href.startsWith("https://")));
    assert.equal(blocks[2].items[1]?.owner, "");
  }
});
