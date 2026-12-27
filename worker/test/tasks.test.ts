import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { canonicalSeriesKey } from "../src/agenda_notes.ts";
import { parseMeetingYaml } from "../src/context.ts";
import { type Db, DbError, type Row, type Stmt } from "../src/db.ts";
import { HttpError } from "../src/http.ts";
import { migrations } from "../src/migrations.gen.ts";
import { DEFAULTS } from "../src/settings.ts";
import { addTask, detail, editTask, loadSettings, setStatus } from "../src/tasks.ts";

// In-memory SQLite workspace implementing the same Db.tx guard semantics as Turso Hrana.
function workspace(throughVersion?: number): { db: Db; sql: DatabaseSync } {
  const sql = new DatabaseSync(":memory:");
  for (const m of migrations.workspace) {
    if (throughVersion !== undefined && m.version > throughVersion) continue;
    for (const s of m.statements) sql.exec(s);
  }
  const runStmt = (q: string, args: readonly unknown[] = []): Row[] => {
    const stmt = sql.prepare(q);
    if (stmt.columns().length) return stmt.all(...(args as (string | number | null)[])) as Row[];
    stmt.run(...(args as (string | number | null)[]));
    return [];
  };
  const db = {
    all: async (q: string, args?: readonly unknown[]) => {
      await Promise.resolve();
      return runStmt(q, args);
    },
    one: async (q: string, args?: readonly unknown[]) => {
      await Promise.resolve();
      return runStmt(q, args)[0];
    },
    run: async (q: string, args?: readonly unknown[]) => {
      await Promise.resolve();
      runStmt(q, args);
    },
    many: async (stmts: readonly Stmt[]) => {
      await Promise.resolve();
      return stmts.map((s) => runStmt(s.sql, s.args));
    },
    tx: async (stmts: readonly Stmt[], guard?: Stmt) => {
      await Promise.resolve();
      sql.exec("BEGIN IMMEDIATE");
      try {
        if (guard) {
          const check = runStmt(`SELECT CASE WHEN (${guard.sql}) THEN 1 ELSE 0 END AS ok`, guard.args);
          if (!check[0]?.ok) throw new DbError("guard failed", true);
        }
        const out = stmts.map((s) => runStmt(s.sql, s.args));
        sql.exec("COMMIT");
        return out;
      } catch (err) {
        sql.exec("ROLLBACK");
        if (err instanceof DbError) throw err;
        throw new DbError(err instanceof Error ? err.message : String(err));
      }
    },
  } as unknown as Db;
  return { db, sql };
}

test("simultaneous adds with the same op_id return the same task", async () => {
  const { db, sql } = workspace();
  const [a, b] = await Promise.all([
    addTask(db, { title: "Renew certificate", op_id: "op-dup-1" }, "bot"),
    addTask(db, { title: "Renew certificate", op_id: "op-dup-1" }, "bot"),
  ]);
  assert.equal(a.id, b.id);
  const count = sql.prepare("SELECT count(*) AS n FROM tasks").get() as { n: number };
  assert.equal(count.n, 1);

  // Also cover the case where the second call picked a different ID and hits operations.op_id UNIQUE.
  const first = await addTask(db, { title: "Follow up", op_id: "op-dup-2" }, "bot");
  let skippedFirstLookup = false;
  const racingDb = {
    ...db,
    one: async (q: string, args?: readonly unknown[]) => {
      if (!skippedFirstLookup && q.includes("FROM operations")) {
        skippedFirstLookup = true;
        return undefined;
      }
      return db.one(q, args);
    },
  } as unknown as Db;
  const second = await addTask(racingDb, { title: "Follow up", op_id: "op-dup-2" }, "bot");
  assert.equal(second.id, first.id);
  const countAfter = sql.prepare("SELECT count(*) AS n FROM tasks").get() as { n: number };
  assert.equal(countAfter.n, 2);
});

test("stale complete and reopen return 409 with the latest task", async () => {
  const { db } = workspace();
  const created = await addTask(db, { title: "Ship release" }, "web");
  assert.equal(created.revision, 1);

  const done = await setStatus(db, created.id, 1, "complete", "web");
  assert.equal(done.revision, 2);

  await assert.rejects(setStatus(db, created.id, 1, "complete", "bot"), (err: unknown) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 409);
    assert.equal(err.code, "conflict");
    const task = err.body?.task as { revision: number; status: string };
    assert.equal(task.revision, 2);
    assert.equal(task.status, "completed");
    return true;
  });

  // Current revision on an already-closed task still returns 422.
  await assert.rejects(
    setStatus(db, created.id, 2, "complete", "bot"),
    (err: unknown) => err instanceof HttpError && err.status === 422,
  );

  const reopened = await setStatus(db, created.id, 2, "reopen", "web");
  assert.equal(reopened.revision, 3);

  await assert.rejects(setStatus(db, created.id, 2, "reopen", "bot"), (err: unknown) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 409);
    const task = err.body?.task as { revision: number; status: string };
    assert.equal(task.revision, 3);
    assert.equal(task.status, "open");
    return true;
  });
});

test("impossible calendar dates are rejected on add and edit", async () => {
  const { db } = workspace();
  for (const bad of ["2026-02-31", "2026-04-31", "2026-02-29", "2026-13-01"]) {
    await assert.rejects(
      addTask(db, { title: "Bad due", due_date: bad }, "web"),
      (err: unknown) => err instanceof HttpError && err.status === 422,
      `add due_date ${bad}`,
    );
    await assert.rejects(
      addTask(db, { title: "Bad plan", planned_date: bad }, "web"),
      (err: unknown) => err instanceof HttpError && err.status === 422,
      `add planned_date ${bad}`,
    );
  }

  const leap = await addTask(db, { title: "Leap day", due_date: "2024-02-29", planned_date: "2024-02-29" }, "web");
  assert.equal(leap.due_date, "2024-02-29");
  assert.equal(leap.planned_date, "2024-02-29");

  for (const bad of ["2026-02-31", "2026-04-31", "2026-02-29", "2026-13-01"]) {
    await assert.rejects(
      editTask(db, leap.id, { revision: leap.revision, due_date: bad }, "web"),
      (err: unknown) => err instanceof HttpError && err.status === 422,
      `edit due_date ${bad}`,
    );
    await assert.rejects(
      editTask(db, leap.id, { revision: leap.revision, planned_date: bad }, "web"),
      (err: unknown) => err instanceof HttpError && err.status === 422,
      `edit planned_date ${bad}`,
    );
  }

  const edited = await editTask(db, leap.id, { revision: leap.revision, due_date: "2024-02-29" }, "web");
  assert.equal(edited.due_date, "2024-02-29");
});

test("loadSettings drops obsolete keys, keeps custom values, and flags unreadable rows", async () => {
  const { db, sql } = workspace();
  sql
    .prepare("INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 3, ?, 'x')")
    .run(JSON.stringify({ obsolete_section: 1, user: { timezone: "Asia/Dhaka", removed_key: "old" } }));

  const loaded = await loadSettings(db);
  assert.equal(loaded.version, 3);
  assert.equal(loaded.settings.user.timezone, "Asia/Dhaka");

  // Genuinely invalid stored settings fall back to the defaults, flagged, with the real version,
  // so the app keeps working and the Settings page warns before anything is saved over them.
  sql
    .prepare("UPDATE settings SET data_json = ? WHERE id = 1")
    .run(JSON.stringify({ user: { timezone: "Mars/Base" } }));
  const broken = await loadSettings(db);
  assert.equal(broken.version, 3);
  assert.equal(broken.settings.user.timezone, DEFAULTS.user.timezone);
  assert.match(broken.invalid ?? "", /Mars\/Base/);
  sql.prepare("UPDATE settings SET data_json = ? WHERE id = 1").run("{not json");
  assert.ok((await loadSettings(db)).invalid);
});

test("canonicalSeriesKey matches Python parity with and without calendar epoch prefixes", () => {
  assert.equal(canonicalSeriesKey("mohseries_R20261207T110000", "primary"), "primary|mohseries");
  assert.equal(canonicalSeriesKey("mohseries_R20261207T110000Z", "team@example.com"), "team@example.com|mohseries");
  assert.equal(canonicalSeriesKey("mohseries", "  "), "primary|mohseries");
  assert.equal(
    canonicalSeriesKey("calendar@0123456789abcdef0123456789abcdef:hash:series:mohseries_R20261207T110000", "primary"),
    "calendar@0123456789abcdef0123456789abcdef:hash:series:mohseries",
  );
  assert.equal(canonicalSeriesKey("", "primary"), "");
  assert.equal(canonicalSeriesKey("   ", "primary"), "");
});

test("parseMeetingYaml parses hosted compact-JSON transcripts and optional waiting_on_others quotes", () => {
  const compactJson = JSON.stringify({
    file_id: "doc-json-1",
    meeting_title: "Mohona Standup",
    meeting_date: "2026-12-11",
    summary: "Reviewed WIF deployment and PR 104.",
    decisions: ["Split WIF into code and DevOps tickets."],
    my_action_items: [
      {
        task: "Verify WIF deployment on UAT",
        requester: "Ishmamur Rahman",
        due: "2026-12-15",
        quote: "Ishmamur: Ehsan, can you verify the WIF deployment on UAT?",
      },
      {
        task: "Share logs",
        requester: "Adib",
        due: null,
        quote: "Adib: Please share the UAT logs.",
      },
    ],
    waiting_on_others: [
      {
        owner: "Adib Rahman",
        item: "Push Mohona 104",
        due: null,
        quote: "Adib: I will push Mohona 104 tonight.",
      },
      {
        owner: "Ishmamur",
        item: "Confirm UAT credentials",
        due: "2026-12-12",
      },
    ],
    open_questions: ["Who owns UAT alerting?"],
  });

  const parsedJson = parseMeetingYaml("doc-json-1", "Fallback Title", "2026-12-11T12:00:00Z", compactJson);
  assert.equal(parsedJson.title, "Mohona Standup");
  assert.equal(parsedJson.date, "2026-12-11");
  assert.equal(parsedJson.summary, "Reviewed WIF deployment and PR 104.");
  assert.deepEqual(parsedJson.decisions, ["Split WIF into code and DevOps tickets."]);
  assert.deepEqual(parsedJson.open_questions, ["Who owns UAT alerting?"]);
  assert.equal(parsedJson.my_action_items.length, 2);
  assert.equal(parsedJson.my_action_items[0]?.quote, "Ishmamur: Ehsan, can you verify the WIF deployment on UAT?");
  assert.equal(parsedJson.my_action_items[1]?.due, "");
  assert.equal(parsedJson.waiting_on_others.length, 2);
  assert.equal(parsedJson.waiting_on_others[0]?.quote, "Adib: I will push Mohona 104 tonight.");
  assert.equal(parsedJson.waiting_on_others[1]?.quote, undefined);

  const yamlWithWaitQuote = [
    "meeting_title: Weekly Sync",
    "meeting_date: '2026-12-10'",
    "summary: Synced on rollout.",
    "waiting_on_others:",
    "- owner: Maya",
    "  item: Publish release notes",
    "  due: '2026-12-12'",
    "  quote: 'Maya: I will publish the release notes by Friday.'",
  ].join("\n");
  const parsedYaml = parseMeetingYaml("doc-yaml-1", "Fallback", "2026-12-10T10:00:00Z", yamlWithWaitQuote);
  assert.equal(parsedYaml.waiting_on_others[0]?.quote, "Maya: I will publish the release notes by Friday.");
});

test("detail() returns stored evidence_json with why and preserves multiple quotes from one transcript", async () => {
  const { db, sql } = workspace();
  const storedEvidence = [
    {
      source: "transcript:doc-moh-11",
      type: "meeting",
      where: "Project Mohona Standup",
      when: "2026-12-11",
      who: "Ishmamur Rahman",
      quote: "Ishmamur: Ehsan, can you verify the WIF deployment on UAT?",
      why: "Asked during Mohona standup to verify WIF on UAT.",
      link: "https://docs.google.com/document/d/doc-moh-11",
      calendar_series_id: "primary|mohseries",
      ordinal: 1,
    },
    {
      source: "transcript:doc-moh-11",
      type: "meeting",
      where: "Project Mohona Standup",
      when: "2026-12-11",
      who: "Ishmamur Rahman",
      quote: "Ishmamur: Also check service account permissions while you are in UAT.",
      why: "Follow-up constraint mentioned later in the same standup.",
      link: "https://docs.google.com/document/d/doc-moh-11",
      calendar_series_id: "primary|mohseries",
      ordinal: 2,
    },
  ];
  sql
    .prepare(
      `INSERT INTO tasks (id, title, project, status, requester, sources_json, evidence_json, created_at, updated_at, last_activity)
       VALUES ('T-201', 'Verify WIF on UAT', 'MOH', 'open', 'Ishmamur Rahman', ?, ?, '2026-12-11T12:00:00Z', '2026-12-11T12:00:00Z', '2026-12-11T12:00:00Z')`,
    )
    .run(JSON.stringify(["transcript:doc-moh-11"]), JSON.stringify(storedEvidence));

  const res = await detail(db, DEFAULTS, "T-201");
  assert.equal(res.evidence.length, 2);
  assert.deepEqual(res.evidence[0], {
    source: "transcript:doc-moh-11",
    type: "meeting",
    when: "2026-12-11",
    title: "Project Mohona Standup",
    who: "Ishmamur Rahman",
    excerpt: "Ishmamur: Ehsan, can you verify the WIF deployment on UAT?",
    why: "Asked during Mohona standup to verify WIF on UAT.",
    link: "https://docs.google.com/document/d/doc-moh-11",
    calendar_series_id: "primary|mohseries",
  });
  assert.equal(res.evidence[1]?.excerpt, "Ishmamur: Also check service account permissions while you are in UAT.");
  assert.equal(res.evidence[1]?.why, "Follow-up constraint mentioned later in the same standup.");
});

test("detail() resolves legacy YAML and hosted compact-JSON transcripts with safe summary fallback", async () => {
  const { db, sql } = workspace();
  const legacyYaml = [
    "meeting_date: '2026-12-09'",
    "summary: Discussed WIF permissions and Q4 documentation updates.",
    "my_action_items:",
    "- task: Verify WIF deployment on UAT",
    "  requester: Ishmamur Rahman",
    "  due: '2026-12-12'",
    "  quote: 'Ishmamur: Ehsan, can you verify WIF deployment on UAT before Friday?'",
    "- task: Update onboarding README docs",
    "  requester: Adib",
    "  due: null",
    "  quote: 'Adib: Please update the onboarding README docs.'",
  ].join("\n");
  const hostedJson = JSON.stringify({
    file_id: "doc-hosted-json",
    meeting_title: "Billing Architecture Review",
    meeting_date: "2026-12-10",
    summary: "Aligned on Stripe webhook idempotency.",
    decisions: [],
    my_action_items: [
      {
        task: "Audit Stripe webhook retries",
        requester: "Nadia",
        due: "2026-12-14",
        quote: "Nadia: Can you audit the Stripe webhook retries by Monday?",
      },
    ],
    waiting_on_others: [],
    open_questions: [],
  });
  sql
    .prepare(
      `INSERT INTO transcripts (file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at)
       VALUES (?, ?, ?, '', ?, 'bundled', '2026-12-10T00:00:00Z')`,
    )
    .run(
      "doc-legacy-yaml",
      "Project Mohona Standup – 2026/12/09 16:58 GMT+06:00 – Notes by Gemini",
      "2026-12-09T11:30:00Z",
      legacyYaml,
    );
  sql
    .prepare(
      `INSERT INTO transcripts (file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at)
       VALUES (?, ?, ?, '', ?, 'bundled', '2026-12-10T00:00:00Z')`,
    )
    .run("doc-hosted-json", "Billing Architecture Review – 2026/12/10", "2026-12-10T11:00:00Z", hostedJson);

  // 1. Legacy YAML transcript matches best action item by title/requester overlap.
  sql
    .prepare(
      `INSERT INTO tasks (id, title, project, status, requester, sources_json, created_at, updated_at, last_activity)
       VALUES ('T-301', 'Verify WIF deployment on UAT', 'MOH', 'open', 'Ishmamur', ?, '2026-12-09T12:00:00Z', '2026-12-09T12:00:00Z', '2026-12-09T12:00:00Z')`,
    )
    .run(JSON.stringify(["transcript:doc-legacy-yaml"]));
  const yamlRes = await detail(db, DEFAULTS, "T-301");
  assert.deepEqual(yamlRes.evidence, [
    {
      source: "transcript:doc-legacy-yaml",
      type: "meeting",
      when: "2026-12-09",
      title: "Project Mohona Standup",
      who: "Ishmamur Rahman",
      excerpt: "Ishmamur: Ehsan, can you verify WIF deployment on UAT before Friday?",
      link: "https://docs.google.com/document/d/doc-legacy-yaml",
    },
  ]);

  // 2. Edited unrelated title falls back safely to summary instead of showing a different task's quote.
  sql
    .prepare(
      `INSERT INTO tasks (id, title, project, status, requester, sources_json, created_at, updated_at, last_activity)
       VALUES ('T-302', 'Coordinate infra budget signoff', 'MOH', 'open', 'Ishmamur', ?, '2026-12-09T12:00:00Z', '2026-12-09T12:00:00Z', '2026-12-09T12:00:00Z')`,
    )
    .run(JSON.stringify(["transcript:doc-legacy-yaml"]));
  const editedRes = await detail(db, DEFAULTS, "T-302");
  assert.equal(editedRes.evidence[0]?.excerpt, "Discussed WIF permissions and Q4 documentation updates.");
  assert.equal(editedRes.evidence[0]?.who, "Ishmamur");

  // 3. Edited title with preserved due_quote still recovers the matching action item's quote.
  sql
    .prepare(
      `INSERT INTO tasks (id, title, project, status, requester, due_quote, sources_json, created_at, updated_at, last_activity)
       VALUES ('T-303', 'Check staging setup', 'MOH', 'open', '', 'verify WIF deployment on UAT before Friday', ?, '2026-12-09T12:00:00Z', '2026-12-09T12:00:00Z', '2026-12-09T12:00:00Z')`,
    )
    .run(JSON.stringify(["transcript:doc-legacy-yaml"]));
  const dueRes = await detail(db, DEFAULTS, "T-303");
  assert.equal(dueRes.evidence[0]?.excerpt, "Ishmamur: Ehsan, can you verify WIF deployment on UAT before Friday?");
  assert.equal(dueRes.evidence[0]?.who, "Ishmamur Rahman");

  // 4. Hosted compact-JSON extracted_yaml resolves cleanly via parseMeetingYaml().
  sql
    .prepare(
      `INSERT INTO tasks (id, title, project, status, requester, sources_json, created_at, updated_at, last_activity)
       VALUES ('T-304', 'Audit Stripe webhook retries', 'BIL', 'open', 'Nadia', ?, '2026-12-10T12:00:00Z', '2026-12-10T12:00:00Z', '2026-12-10T12:00:00Z')`,
    )
    .run(JSON.stringify(["transcript:doc-hosted-json"]));
  const jsonRes = await detail(db, DEFAULTS, "T-304");
  assert.deepEqual(jsonRes.evidence, [
    {
      source: "transcript:doc-hosted-json",
      type: "meeting",
      when: "2026-12-10",
      title: "Billing Architecture Review",
      who: "Nadia",
      excerpt: "Nadia: Can you audit the Stripe webhook retries by Monday?",
      link: "https://docs.google.com/document/d/doc-hosted-json",
    },
  ]);
});

test("detail() merges mixed legacy sources and stored evidence_json in sources_json order", async () => {
  const { db, sql } = workspace();
  sql
    .prepare(
      `INSERT INTO transcripts (file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at)
       VALUES ('doc-orig', 'Mohona Standup – 2026/12/08 17:00 GMT+06:00 – Notes by Gemini', '2026-12-08T11:00:00Z', '', ?, 'bundled', '2026-12-08T11:00:00Z')`,
    )
    .run(
      "meeting_date: '2026-12-08'\nsummary: Kickoff standup.\nmy_action_items:\n- task: Verify WIF deployment\n  requester: Ishmamur\n  quote: 'Ishmamur: Kickoff ask to verify WIF deployment.'",
    );
  sql
    .prepare(
      `INSERT INTO raw_items (source_key, source_type, container, thread_id, item_timestamp, modified_token, payload_json, fetched_at)
       VALUES ('chat:spaces/S1/messages/M1', 'chat', 'Mohona Chat', 'spaces/S1/threads/T1', '2026-12-09T09:00:00Z', 'm1', ?, '2026-12-09T09:00:00Z')`,
    )
    .run(JSON.stringify({ sender: "Adib", text: "Any update on WIF verification?" }));

  const storedNew = [
    {
      source: "transcript:doc-followup",
      type: "meeting",
      where: "Mohona Standup",
      when: "2026-12-11",
      who: "Ishmamur Rahman",
      quote: "Ishmamur: Let's wrap up WIF verification today.",
      why: "Reconfirmed during Dec 11 standup.",
      link: "https://docs.google.com/document/d/doc-followup",
      ordinal: 1,
    },
    {
      source: "transcript:doc-followup",
      type: "meeting",
      where: "Mohona Standup",
      when: "2026-12-11",
      who: "Adib",
      quote: "Adib: Ping me once WIF verification is green.",
      link: "https://docs.google.com/document/d/doc-followup",
      ordinal: 2,
    },
  ];
  sql
    .prepare(
      `INSERT INTO tasks (id, title, project, status, requester, sources_json, evidence_json, created_at, updated_at, last_activity)
       VALUES ('T-401', 'Verify WIF deployment', 'MOH', 'open', 'Ishmamur', ?, ?, '2026-12-08T12:00:00Z', '2026-12-11T12:00:00Z', '2026-12-11T12:00:00Z')`,
    )
    .run(
      JSON.stringify(["transcript:doc-orig", "chat:spaces/S1/messages/M1", "transcript:doc-followup"]),
      JSON.stringify(storedNew),
    );

  const res = await detail(db, DEFAULTS, "T-401");
  assert.deepEqual(
    res.evidence.map((e) => e.source),
    ["transcript:doc-orig", "chat:spaces/S1/messages/M1", "transcript:doc-followup", "transcript:doc-followup"],
  );
  // Original legacy ask stays evidence[0].
  assert.equal(res.evidence[0]?.excerpt, "Ishmamur: Kickoff ask to verify WIF deployment.");
  assert.equal(res.evidence[1]?.excerpt, "Any update on WIF verification?");
  assert.equal(res.evidence[2]?.why, "Reconfirmed during Dec 11 standup.");
  assert.equal(res.evidence[3]?.excerpt, "Adib: Ping me once WIF verification is green.");
});

test("detail() tolerates pre-0019 workspaces without evidence_json or calendar_series_id columns", async () => {
  const { db, sql } = workspace(18);
  const taskCols = (sql.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(!taskCols.includes("evidence_json"));

  sql
    .prepare(
      `INSERT INTO transcripts (file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at)
       VALUES ('doc-pre19', 'Pre-0019 Standup – 2026/12/05', '2026-12-05T10:00:00Z', '', ?, 'bundled', '2026-12-05T10:00:00Z')`,
    )
    .run(
      "meeting_date: '2026-12-05'\nsummary: Legacy pre-0019 summary.\nmy_action_items:\n- task: Rotate API key\n  requester: Dana\n  quote: 'Dana: Please rotate the API key.'",
    );
  sql
    .prepare(
      `INSERT INTO tasks (id, title, project, status, requester, sources_json, created_at, updated_at, last_activity)
       VALUES ('T-501', 'Rotate API key', 'OPS', 'open', 'Dana', ?, '2026-12-05T11:00:00Z', '2026-12-05T11:00:00Z', '2026-12-05T11:00:00Z')`,
    )
    .run(JSON.stringify(["transcript:doc-pre19"]));

  const res = await detail(db, DEFAULTS, "T-501");
  assert.equal(res.evidence.length, 1);
  assert.equal(res.evidence[0]?.title, "Pre-0019 Standup");
  assert.equal(res.evidence[0]?.when, "2026-12-05");
  assert.equal(res.evidence[0]?.who, "Dana");
  assert.equal(res.evidence[0]?.excerpt, "Dana: Please rotate the API key.");
});
