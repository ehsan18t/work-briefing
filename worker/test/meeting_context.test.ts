import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { ContextBundle, MeetingContextBundle } from "../../shared/types.ts";
import { cleanMeetingTitle, parseNoteBlocks } from "../../web/src/features/context/markdown.ts";
import { canonicalSeriesKey } from "../src/agenda_notes.ts";
import { getMeetingAlertContext } from "../src/context.ts";
import { getMeetingContext } from "../src/meeting_context.ts";
import { DEFAULTS } from "../src/settings.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function fixture(t: TestContext, opts?: { throughVersion?: number }) {
  const { db, sql } = workspace(
    undefined,
    opts?.throughVersion !== undefined ? { throughVersion: opts.throughVersion } : undefined,
  );
  t.after(() => sql.close());
  const { request, session } = await moneyWorker(t, db, sql);

  const settings = structuredClone(DEFAULTS);
  settings.user.name = "Ehsan Khan";
  settings.user.email = "ehsan@example.test";
  settings.projects = [
    {
      name: "Ensurily",
      shorthand: "ENS",
      keywords: [],
      chat_spaces: [],
      github_repos: [],
      jira_site: "https://ensurily.atlassian.net",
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
    evOpts?: {
      ids?: string[];
      docs?: string[];
      status?: string;
      my_rsvp?: string;
      calendar?: string;
      description?: string;
      organizer?: string;
      organizer_email?: string;
      attendees?: string[];
      attendee_records?: { name: string; email: string; status: string; self?: boolean }[];
      attendee_count?: number;
      attendeesOmitted?: boolean;
    },
  ) {
    addCal.run(
      key,
      evOpts?.calendar ?? "primary",
      series,
      start,
      JSON.stringify({
        title,
        status: evOpts?.status ?? "confirmed",
        my_rsvp: evOpts?.my_rsvp ?? "accepted",
        start,
        ...(evOpts?.ids ? { attached_doc_ids: evOpts.ids } : {}),
        ...(evOpts?.docs ? { attached_docs: evOpts.docs } : {}),
        ...(evOpts?.description ? { description: evOpts.description } : {}),
        ...(evOpts?.organizer ? { organizer: evOpts.organizer } : {}),
        ...(evOpts?.organizer_email ? { organizer_email: evOpts.organizer_email } : {}),
        ...(evOpts?.attendees ? { attendees: evOpts.attendees } : {}),
        ...(evOpts?.attendee_records ? { attendee_records: evOpts.attendee_records } : {}),
        ...(evOpts?.attendee_count !== undefined ? { attendee_count: evOpts.attendee_count } : {}),
        ...(evOpts?.attendeesOmitted ? { attendeesOmitted: true } : {}),
      }),
    );
  }

  const has0019 = Boolean(
    sql.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meeting_briefs'").get(),
  );

  const addDoc = has0019
    ? sql.prepare(
        `INSERT INTO transcripts(file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at, calendar_series_id)
         VALUES (?, ?, '2026-12-12T00:00:00Z', ?, ?, 'bundled', 'now', ?)`,
      )
    : sql.prepare(
        `INSERT INTO transcripts(file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at)
         VALUES (?, ?, '2026-12-12T00:00:00Z', ?, ?, 'bundled', 'now')`,
      );
  function doc(id: string, title: string, yaml: string, markdown = "", seriesId = "") {
    if (has0019) addDoc.run(id, title, markdown, yaml, seriesId);
    else addDoc.run(id, title, markdown, yaml);
  }

  const addTask = has0019
    ? sql.prepare(
        `INSERT INTO tasks(id, title, project, scope, kind, source_id, status, requester, waiting_on_me, sources_json, refs_json, link, evidence_json, created_at, updated_at, completed_at, last_activity)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-12-10T00:00:00Z', ?, ?, '2026-12-12T00:00:00Z')`,
      )
    : sql.prepare(
        `INSERT INTO tasks(id, title, project, scope, kind, source_id, status, requester, waiting_on_me, sources_json, refs_json, link, created_at, updated_at, completed_at, last_activity)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-12-10T00:00:00Z', ?, ?, '2026-12-12T00:00:00Z')`,
      );
  function task(
    id: string,
    title: string,
    project: string,
    tOpts?: {
      scope?: "work" | "personal";
      kind?: string;
      source_id?: string | null;
      status?: string;
      requester?: string;
      waiting_on_me?: string;
      sources?: string[];
      refs?: string[];
      link?: string;
      evidence?: unknown[];
      updated_at?: string;
      completed_at?: string | null;
    },
  ) {
    const args = [
      id,
      title,
      project,
      tOpts?.scope ?? "work",
      tOpts?.kind ?? "task",
      tOpts?.source_id ?? null,
      tOpts?.status ?? "open",
      tOpts?.requester ?? "",
      tOpts?.waiting_on_me ?? "",
      JSON.stringify(tOpts?.sources ?? []),
      JSON.stringify(tOpts?.refs ?? []),
      tOpts?.link ?? "",
      ...(has0019 ? [JSON.stringify(tOpts?.evidence ?? [])] : []),
      tOpts?.updated_at ?? "2026-12-12T00:00:00Z",
      tOpts?.completed_at ?? null,
    ];
    addTask.run(...args);
  }

  const addNote = has0019
    ? sql.prepare(
        `INSERT INTO notes(id, type, title, who, due, link, sources_json, evidence_json, first_seen, closed_at)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
      )
    : sql.prepare(
        `INSERT INTO notes(id, type, title, who, due, link, sources_json, first_seen, closed_at)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`,
      );
  function note(
    id: string,
    type: string,
    title: string,
    nOpts?: {
      who?: string;
      due?: string | null;
      sources?: string[];
      evidence?: unknown[];
      first_seen?: string;
      closed_at?: string | null;
    },
  ) {
    const args = [
      id,
      type,
      title,
      nOpts?.who ?? "",
      nOpts?.due ?? null,
      JSON.stringify(nOpts?.sources ?? []),
      ...(has0019 ? [JSON.stringify(nOpts?.evidence ?? [])] : []),
      nOpts?.first_seen ?? "2026-12-12T00:00:00Z",
      nOpts?.closed_at ?? null,
    ];
    addNote.run(...args);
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

  return { db, sql, settings, event, doc, task, note, meetingContext, topicContext, request, session };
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
  assert.equal(ctx.brief_mode, "live");
  // Strict ad-hoc fallback surfaces at most 2 multi-term title-matched past meetings (never routine standups)
  // and at most 3 multi-term open tasks (never unrelated Jira backlog or RSVP noise).
  assert.deepEqual(
    ctx.meetings.map((m) => m.file_id),
    ["doc-dryrun-1", "doc-demo-dryrun"],
  );
  assert.deepEqual(
    ctx.open_tasks.map((t) => t.id),
    ["T-074", "T-071"],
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

test("cached brief hit, split-series canonical fallback (never sibling custom row), and live overlay", async (t) => {
  const { sql, event, doc, task, note, meetingContext } = await fixture(t);

  const seriesKey = canonicalSeriesKey("mohseries_R20261207T110000", "primary");
  assert.equal(seriesKey, "primary|mohseries");

  // Two upcoming occurrences: norm occurrence (new split event_key) + customized sibling occurrence.
  event(
    "calendar:primary:moh-norm-next",
    "Project Mohona Standup",
    "2099-12-16T11:00:00Z",
    "mohseries_R20261214T110000",
    {
      description: "Also check ENS-555 and acme/mohona#104",
      attendee_records: [
        { name: "Ehsan Khan", email: "ehsan@example.test", status: "accepted", self: true },
        { name: "Ishmamur Rahman", email: "ishmamur@example.test", status: "accepted" },
      ],
      attendee_count: 2,
    },
  );
  event(
    "calendar:primary:moh-custom",
    "Project Mohona Standup - Security Deep Dive",
    "2099-12-18T11:00:00Z",
    "mohseries_R20261214T110000",
  );

  doc(
    "doc-moh-11",
    "Project Mohona Standup – 2026/12/11 16:58 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-11'\nsummary: Reviewed WIF.\nopen_questions:\n- Confirm UAT WIF?",
    "# TAB: Quick notes\n\n## Highlights\n- UAT WIF needs verification.",
    seriesKey,
  );

  // Tasks:
  // T-101: open work task in cached brief
  // T-102: series task completed AFTER refresh -> promoted to done_since_last
  // T-103: series task CANCELLED after refresh -> dropped, NEVER promoted to done_since_last
  // T-104: task converted to personal after refresh -> MUST be filtered out!
  // T-105: RSVP task accidentally in cache -> MUST be filtered out!
  // T-106: brand-new post-refresh delta task requested by active attendee (offset timestamp > generated_at)
  // T-107: existing open Jira ticket (old updated_at) referenced in live payload.description -> surfaced immediately!
  // T-108: existing open PR review task referenced in live payload.description -> surfaced immediately!
  task("T-101", "Verify WIF deployment on UAT", "MOH", {
    requester: "Ishmamur Rahman",
    sources: ["transcript:doc-moh-11"],
    updated_at: "2026-12-12T08:00:00Z",
  });
  task("T-102", "Update service account IAM roles", "MOH", {
    status: "completed",
    sources: ["transcript:doc-moh-11"],
    evidence: [{ source: "transcript:doc-moh-11", calendar_series_id: seriesKey }],
    updated_at: "2026-12-13T10:00:00Z",
    completed_at: "2026-12-13T10:00:00Z",
  });
  task("T-103", "Dropped spike task", "MOH", {
    status: "cancelled",
    sources: ["transcript:doc-moh-11"],
    evidence: [{ source: "transcript:doc-moh-11", calendar_series_id: seriesKey }],
    updated_at: "2026-12-13T11:00:00Z",
    completed_at: "2026-12-13T11:00:00Z",
  });
  task("T-104", "Personal dentist appointment", "General", {
    scope: "personal",
    requester: "Ishmamur Rahman",
    updated_at: "2026-12-13T12:00:00Z",
  });
  task("T-105", "RSVP Mohona Standup", "General", {
    kind: "rsvp",
    source_id: "rsvp:mohseries",
    updated_at: "2026-12-13T12:00:00Z",
  });
  // Note: +06:00 offset timestamp (2026-12-12T16:30:00+06:00 == 2026-12-12T10:30:00Z > generated_at 2026-12-12T10:00:00Z)
  // Raw lexicographical comparison would get this right or wrong across offsets; julianday() handles it accurately.
  task("T-106", "Prepare WIF rollback steps", "MOH", {
    requester: "ishmamur@example.test",
    updated_at: "2026-12-12T16:30:00+06:00",
  });
  task("T-107", "Fix ENS-555 token expiry", "ENS", {
    source_id: "jira:https://ensurily.atlassian.net/browse/ENS-555",
    refs: ["https://ensurily.atlassian.net/browse/ENS-555"],
    updated_at: "2026-12-01T00:00:00Z",
  });
  task("T-108", "Review Mohona PR 104", "MOH", {
    source_id: "review:acme/mohona#104",
    refs: ["acme/mohona#104"],
    updated_at: "2026-12-01T00:00:00Z",
  });

  // Notes: W-001 open, W-002 closed (dropped), W-003 new delta waiting on attendee, F-001 open info note.
  note("W-001", "waiting", "Push Mohona 104", { who: "Adib", first_seen: "2026-12-12T08:00:00Z" });
  note("W-002", "waiting", "Already delivered spec", {
    who: "Ishmamur",
    first_seen: "2026-12-12T08:00:00Z",
    closed_at: "2026-12-12T12:00:00Z",
  });
  note("W-003", "waiting", "Share UAT credentials", {
    who: "Ishmamur Rahman",
    first_seen: "2026-12-12T17:00:00+06:00",
  });
  note("F-001", "info", "UAT environment freeze starts Friday", {
    sources: ["transcript:doc-moh-11"],
    first_seen: "2026-12-12T08:00:00Z",
  });

  const normBriefJson = {
    version: 1,
    project: "MOH",
    prev_occurrence_at: "2026-12-11T11:00:00Z",
    series_docs: [
      { file_id: "doc-run", title: "Mohona Running Notes", link: "https://docs.google.com/document/d/doc-run" },
    ],
    series_meeting_ids: ["doc-moh-11"],
    related_meeting_ids: [],
    prep_bullets: [
      { text: "Confirm UAT WIF verification status", refs: ["T-101"] },
      { text: "Personal task bullet should be dropped", refs: ["T-104"] },
      { text: "Review UAT open question from last session", refs: ["last_meeting"] },
    ],
    open_tasks: [
      { id: "T-101", edge: "series", reason: "From last standup · asked by Ishmamur", quote: "Ishmamur: verify WIF" },
      { id: "T-102", edge: "series", reason: "IAM role updates" },
      { id: "T-103", edge: "series", reason: "Dropped spike" },
      { id: "T-104", edge: "attendee", reason: "Leaked personal" },
      { id: "T-105", edge: "series", reason: "Leaked rsvp" },
    ],
    waiting_on_others: [
      { id: "W-001", edge: "series", reason: "Adib promised Mohona 104" },
      { id: "W-002", edge: "attendee", reason: "Closed waiting" },
    ],
    done_since_last: [],
    notes: [{ id: "F-001", edge: "series" }],
  };

  const customSiblingBriefJson = {
    version: 1,
    project: "SEC",
    prev_occurrence_at: "2026-12-11T11:00:00Z",
    series_docs: [],
    series_meeting_ids: [],
    related_meeting_ids: [],
    prep_bullets: [{ text: "CUSTOM SIBLING SHOULD NEVER BE HIT BY NORM OCCURRENCE", refs: ["last_meeting"] }],
    open_tasks: [],
    waiting_on_others: [],
    done_since_last: [],
    notes: [],
  };

  const insertBrief = sql.prepare(
    `INSERT INTO meeting_briefs(brief_key, series_key, event_key, input_hash, mode, brief_json, generated_at, updated_at)
     VALUES (?, ?, ?, 'hash1', ?, ?, '2026-12-12T10:00:00Z', '2026-12-12T10:00:00Z')`,
  );
  // Norm row has older event_key (simulating a split occurrence); custom sibling has same series_key!
  insertBrief.run(seriesKey, seriesKey, "calendar:primary:moh-old-key", "ai", JSON.stringify(normBriefJson));
  insertBrief.run(
    "calendar:primary:moh-custom",
    seriesKey,
    "calendar:primary:moh-custom",
    "ai",
    JSON.stringify(customSiblingBriefJson),
  );

  // 1. Opening the norm occurrence falls back strictly to brief_key = seriesKey (never the custom sibling row).
  const ctx = await meetingContext("calendar:primary:moh-norm-next");
  assert.equal(ctx.brief_mode, "ai");
  assert.equal(ctx.event.project, "MOH");
  assert.deepEqual(
    ctx.prep_bullets?.map((b) => b.text),
    ["Confirm UAT WIF verification status", "Review UAT open question from last session"],
  );
  // Open tasks include T-101 (cached), T-107 & T-108 (live description refs), T-106 (delta attendee).
  // Closed T-102/T-103, personal T-104, and RSVP T-105 are ALL excluded.
  assert.deepEqual(
    ctx.open_tasks.map((x) => x.id),
    ["T-101", "T-107", "T-108", "T-106"],
  );
  assert.equal(ctx.task_reasons?.["T-101"]?.reason, "From last standup · asked by Ishmamur");
  assert.equal(ctx.task_reasons?.["T-101"]?.quote, "Ishmamur: verify WIF");
  assert.equal(ctx.task_reasons?.["T-107"]?.edge, "ref");
  assert.equal(ctx.task_reasons?.["T-108"]?.edge, "ref");
  assert.equal(ctx.task_reasons?.["T-106"]?.edge, "attendee");
  // Completed series task T-102 promoted to done_since_last; cancelled T-103 excluded!
  assert.deepEqual(
    ctx.done_since_last?.map((x) => x.id),
    ["T-102"],
  );
  // Closed waiting W-002 dropped; open W-001 + delta W-003 present.
  assert.deepEqual(
    ctx.waiting_on_others.map((w) => w.id),
    ["W-001", "W-003"],
  );
  assert.equal(ctx.waiting_reasons?.["W-001"], "Adib promised Mohona 104");
  assert.deepEqual(
    ctx.notes.map((n) => n.id),
    ["F-001"],
  );
  assert.equal(ctx.series_meetings[0]?.file_id, "doc-moh-11");
  assert.ok(ctx.series_meetings[0]?.note_tab?.body.includes("UAT WIF needs verification"));

  // 2. Opening the custom sibling occurrence hits its exact event_key row.
  const customCtx = await meetingContext("calendar:primary:moh-custom");
  assert.equal(customCtx.event.project, "SEC");
  assert.equal(customCtx.prep_bullets?.[0]?.text, "CUSTOM SIBLING SHOULD NEVER BE HIT BY NORM OCCURRENCE");
});

test("bounded cache-miss fallback handles pre-0019 workspaces, small vs large attendee calls, and done_since_last", async (t) => {
  // Test pre-0019 workspace (throughVersion: 18 -> no meeting_briefs, no calendar_series_id, no evidence_json).
  const pre = await fixture(t, { throughVersion: 18 });
  pre.event("calendar:primary:pre-next", "Project Mohona Standup", "2099-12-16T11:00:00Z", "mohpre", {
    attendee_records: [
      { name: "Ehsan Khan", email: "ehsan@example.test", status: "accepted", self: true },
      { name: "Adib Rahman", email: "adib@example.test", status: "accepted" },
    ],
    attendee_count: 2,
  });
  pre.event("calendar:primary:pre-prev", "Project Mohona Standup", "2026-12-11T11:00:00Z", "mohpre", {
    ids: ["doc-pre-11"],
  });
  pre.doc(
    "doc-pre-11",
    "Project Mohona Standup – 2026/12/11 16:58 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-11'\nsummary: Pre-0019 standup summary.",
  );
  pre.task("T-201", "Follow up on Mohona API", "MOH", { sources: ["transcript:doc-pre-11"] });
  pre.task("T-202", "Answer Adib question", "OtherProj", { requester: "Adib Rahman" });
  pre.task("T-203", "Personal errand for Adib", "General", { scope: "personal", requester: "Adib Rahman" });
  pre.task("T-204", "Completed Mohona cleanup", "MOH", {
    status: "completed",
    sources: ["transcript:doc-pre-11"],
    completed_at: "2026-12-12T10:00:00Z",
  });
  pre.task("T-205", "Cancelled Mohona task", "MOH", {
    status: "cancelled",
    sources: ["transcript:doc-pre-11"],
    completed_at: "2026-12-12T11:00:00Z",
  });

  const preCtx = await getMeetingContext(pre.db, pre.settings, "calendar:primary:pre-next");
  assert.equal(preCtx.brief_mode, "live");
  assert.deepEqual(
    preCtx.series_meetings.map((m) => m.file_id),
    ["doc-pre-11"],
  );
  // Small call (1 other attendee <= 5): includes series T-201 + attendee T-202 (even from OtherProj), excludes personal T-203.
  assert.deepEqual(
    preCtx.open_tasks.map((x) => x.id),
    ["T-201", "T-202"],
  );
  // Completed series task T-204 is in done_since_last; cancelled T-205 is excluded.
  assert.deepEqual(
    preCtx.done_since_last?.map((x) => x.id),
    ["T-204"],
  );

  // Large call (attendeesOmitted: true) restricts attendee matching to the meeting's detected project only.
  const large = await fixture(t);
  large.event("calendar:primary:large-ens", "ENS All Hands", "2099-12-16T11:00:00Z", null, {
    attendee_records: [
      { name: "Ehsan Khan", email: "ehsan@example.test", status: "accepted", self: true },
      { name: "Adib Rahman", email: "adib@example.test", status: "accepted" },
    ],
    attendeesOmitted: true,
  });
  large.task("T-301", "ENS release checklist", "ENS", { requester: "Adib Rahman" });
  large.task("T-302", "Unrelated Mohona task for Adib", "MOH", { requester: "Adib Rahman" });

  const largeCtx = await large.meetingContext("calendar:primary:large-ens");
  assert.equal(largeCtx.brief_mode, "live");
  assert.deepEqual(
    largeCtx.open_tasks.map((x) => x.id),
    ["T-301"],
  );

  // Legacy pre-PR1 small 1:1 payload (only `attendees`, no `attendee_count`/`attendee_records`) still behaves as a small call.
  const legacySmall = await fixture(t);
  legacySmall.event("calendar:primary:legacy-1on1", "Weekly 1:1", "2099-12-16T11:00:00Z", null, {
    attendees: ["Ehsan Khan (accepted)", "Adib Rahman (accepted)"],
  });
  legacySmall.task("T-310", "Send architecture notes to Adib", "MOH", { requester: "Adib Rahman" });
  const legacyCtx = await legacySmall.meetingContext("calendar:primary:legacy-1on1");
  assert.deepEqual(
    legacyCtx.open_tasks.map((x) => x.id),
    ["T-310"],
  );

  // Cached brief overlay: without prev_occurrence_at, editing an old completed series task does NOT promote it to done_since_last;
  // and post-overlay open_tasks are capped at 8, waiting_on_others at 5.
  const capFix = await fixture(t);
  const capSeries = canonicalSeriesKey("capseries", "primary");
  capFix.event("calendar:primary:cap-ev", "Mohona Sync", "2099-12-16T11:00:00Z", "capseries", {
    attendee_records: [
      { name: "Ehsan Khan", email: "ehsan@example.test", status: "accepted", self: true },
      { name: "Adib Rahman", email: "adib@example.test", status: "accepted" },
    ],
    attendee_count: 2,
  });
  capFix.task("T-800", "Old completed series task touched after refresh", "MOH", {
    status: "completed",
    evidence: [{ source: "transcript:old-doc", calendar_series_id: capSeries }],
    completed_at: "2026-06-01T10:00:00Z",
    updated_at: "2026-12-13T10:00:00Z",
  });
  for (let i = 1; i <= 10; i++) {
    capFix.task(`T-81${i}`, `Delta open task ${i}`, "MOH", {
      requester: "Adib Rahman",
      updated_at: "2026-12-13T10:00:00Z",
    });
  }
  for (let i = 1; i <= 7; i++) {
    capFix.note(`W-81${i}`, "waiting", `Delta waiting ${i}`, {
      who: "Adib Rahman",
      first_seen: "2026-12-13T10:00:00Z",
    });
  }
  capFix.sql
    .prepare(
      `INSERT INTO meeting_briefs(brief_key, series_key, event_key, input_hash, mode, brief_json, generated_at, updated_at)
       VALUES (?, ?, 'calendar:primary:cap-ev', 'h', 'deterministic', ?, '2026-12-12T10:00:00Z', '2026-12-12T10:00:00Z')`,
    )
    .run(
      capSeries,
      capSeries,
      JSON.stringify({
        version: 1,
        project: "MOH",
        prev_occurrence_at: "",
        series_docs: [],
        series_meeting_ids: [],
        related_meeting_ids: [],
        prep_bullets: [],
        open_tasks: [],
        waiting_on_others: [],
        done_since_last: [],
        notes: [],
      }),
    );
  const capCtx = await capFix.meetingContext("calendar:primary:cap-ev");
  assert.deepEqual(capCtx.done_since_last, []);
  assert.equal(capCtx.open_tasks.length, 8);
  assert.equal(capCtx.waiting_on_others.length, 5);
});

test("strict ad-hoc fallback caps at <=3 tasks and <=2 multi-term title-matched meetings, and skips when hard edges hit", async (t) => {
  const { event, doc, task, meetingContext } = await fixture(t);

  event("calendar:primary:adhoc-1", "Payment Gateway Migration Review", "2099-12-16T14:00:00Z", null);
  doc(
    "doc-pg-1",
    "Payment Gateway Migration Kickoff – 2026/12/10 10:00 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-10'\nsummary: Kickoff.",
  );
  doc(
    "doc-pg-2",
    "Payment Gateway Migration Dry Run – 2026/12/11 10:00 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-11'\nsummary: Dry run.",
  );
  doc(
    "doc-pg-3",
    "Payment Gateway Migration Followup – 2026/12/09 10:00 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-09'\nsummary: Older followup.",
  );
  doc(
    "doc-single-term",
    "Payment Weekly Standup – 2026/12/12 10:00 GMT+06:00 – Notes by Gemini",
    "meeting_date: '2026-12-12'\nsummary: Mentioned gateway migration in body only.",
  );

  for (let i = 1; i <= 5; i++) {
    task(`T-40${i}`, `Payment gateway migration step ${i}`, "General");
  }
  task("T-499", "Personal payment gateway migration note", "General", { scope: "personal" });

  const ctx = await meetingContext("calendar:primary:adhoc-1");
  assert.equal(ctx.brief_mode, "live");
  assert.equal(ctx.open_tasks.length, 3);
  assert.ok(!ctx.open_tasks.some((x) => x.id === "T-499"));
  assert.deepEqual(
    ctx.meetings.map((m) => m.file_id),
    ["doc-pg-2", "doc-pg-1"],
  );
});
