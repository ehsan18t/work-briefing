import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import cases from "../../tests/fixtures/ai/worker_transcript_cases.json" with { type: "json" };
import settingsCases from "../../tests/fixtures/ai/worker_transcript_settings_cases.json" with { type: "json" };
import {
  inspectHostedTranscript,
  renderHostedTranscript,
  type TranscriptAuthority,
} from "../src/ai_transcript_render.ts";
import template from "../src/ai_transcript_template.json" with { type: "json" };
import { sha256 } from "../src/crypto.ts";
import type { Row } from "../src/db.ts";

async function fixture(t: TestContext, n = 0, overrides: Partial<(typeof cases)[number]["row"]> = {}) {
  const sample = cases[n];
  assert.ok(sample);
  const row = { ...sample.row, ...overrides };
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(`CREATE TABLE settings(id INTEGER PRIMARY KEY,version INTEGER,data_json TEXT);
    CREATE TABLE transcripts(file_id TEXT,title TEXT, modified_time TEXT, raw_markdown TEXT, status TEXT DEFAULT 'pending_extraction',extracted_yaml TEXT,exported_batch_id TEXT);
    CREATE TABLE sync_state(key TEXT PRIMARY KEY,value TEXT);`);
  sql.prepare("INSERT INTO settings VALUES(1,?,?)").run(row.version, row.data_json);
  sql
    .prepare("INSERT INTO transcripts(file_id,title,modified_time,raw_markdown) VALUES(?,?,?,?)")
    .run(row.file_id, row.title, row.modified_time, row.raw_markdown);
  const who = { ownerId: "fixture-owner", workspaceId: sample.workspace, sourceId: row.file_id };
  const att = {
    ...who,
    sourceRevision: row.modified_time,
    bodySha256: await sha256(row.raw_markdown),
    titleSha256: await sha256(row.title),
    settingsSha256: await sha256(row.data_json),
    settingsVersion: row.version,
    inheritedClasses: ["transcripts", "history"] as const,
    db: {
      async all(query: string, args: readonly (number | string | null)[] = []) {
        return sql.prepare(query).all(...args) as Row[];
      },
    },
  };
  const read: TranscriptAuthority = async () => att;
  return { sql, who, att, read, row, sample };
}

test("Worker template still matches the complete Python recipe, with all placeholders in place", () => {
  const python = readFileSync(new URL("../../core/prompts.py", import.meta.url), "utf8");
  const s = python.split('TRANSCRIPT_EXTRACTION_PROMPT = """\\\n')[1]?.split('"""')[0];
  assert.equal(template.join("\n"), s);
});
test("actual SQLite renderer matches independently generated Python work/message digests and exact raw bytes", async (t) => {
  for (let i = 0; i < cases.length; i++) {
    const { who, read, sample, row } = await fixture(t, i);
    const m = await inspectHostedTranscript(read, who);
    assert.ok(m);
    assert.equal(m.recipe, "transcript.extract.legacy-yaml:v1");
    assert.deepEqual(m.requiredClasses, ["transcripts", "identity", "project_vocabulary", "history"]);
    assert.ok(!JSON.stringify(m).includes("My Name:"));
    assert.ok(!JSON.stringify(m).includes(row.title));
    assert.deepEqual(
      {
        plan_id: m.work.primary.plan_id,
        unit_id: m.work.primary.unit_id,
        end_byte: m.work.primary.end_byte,
        message_sha256: m.messageSha256,
      },
      sample.expected,
    );
    const result = await renderHostedTranscript(read, m, m.work);
    assert.ok(result);
    assert.deepEqual(result.evidence, [{ alias: "s1", part: m.work.primary }]);
    assert.ok(result.messages[0]?.content.endsWith(`\n${row.raw_markdown}\n`));
    assert.equal(await sha256(JSON.stringify(result.messages)), m.messageSha256);
  }
});
test("only single complete committed source and exact job refs; zero caller-provided text and no fallback", async (t) => {
  const { sql, who, read } = await fixture(t);
  const m = await inspectHostedTranscript(read, who);
  assert.ok(m);
  for (const req of [
    null,
    { ...m.work, raw_text: "fake" },
    { ...m.work, context: [m.work.primary] },
    { ...m.work, primary: { ...m.work.primary, text: "fake" } },
    { ...m.work, primary: { ...m.work.primary, ordinal: 1 } },
    { ...m.work, primary: { ...m.work.primary, end_byte: m.work.primary.end_byte - 1 } },
    { ...m.work, stage: "evidence_review" },
  ]) {
    let calls = 0;
    assert.equal(
      await renderHostedTranscript(
        async (a) => {
          calls++;
          return read(a);
        },
        m,
        req,
      ),
      null,
    );
    assert.equal(calls, 0);
  }
  for (const q of [
    "INSERT INTO sync_state VALUES('transcript_parts:fixture-F','')",
    "UPDATE transcripts SET status='extracted'",
    "UPDATE transcripts SET exported_batch_id='old'",
    "UPDATE transcripts SET extracted_yaml=''",
    "INSERT INTO transcripts SELECT * FROM transcripts",
    "DELETE FROM settings",
    "DELETE FROM transcripts",
    "UPDATE transcripts SET raw_markdown=CAST('exact' AS BLOB)",
  ]) {
    sql.exec("SAVEPOINT x");
    sql.exec(q);
    assert.equal(await inspectHostedTranscript(read, who), null);
    sql.exec("ROLLBACK TO x; RELEASE x");
  }
});
test("mismatched authority, content, classifications and workspace fail closed", async (t) => {
  const { att, who, read, sql } = await fixture(t);
  const m = await inspectHostedTranscript(read, who);
  assert.ok(m);
  for (const bad of [
    { ownerId: "other" },
    { workspaceId: "other" },
    { sourceId: "other" },
    { sourceRevision: "other" },
    { bodySha256: "0".repeat(64) },
    { settingsSha256: "0".repeat(64) },
    { titleSha256: "0".repeat(64) },
    { settingsVersion: 4 },
    { inheritedClasses: [] },
    { inheritedClasses: ["identity"] },
    { inheritedClasses: ["transcripts", "unknown"] },
  ]) {
    assert.equal(await inspectHostedTranscript(async () => ({ ...att, ...bad }) as typeof att, who), null);
  }
  assert.equal(
    await inspectHostedTranscript(async () => {
      throw Error("sensitive");
    }, who),
    null,
  );
  for (const bad of [
    { messageSha256: "0".repeat(64) },
    { recipe: "transcript.extract:v1" },
    { requiredClasses: ["transcripts"] },
    { requiredClasses: ["transcripts", "identity", "project_vocabulary", "mail", "history"] },
    { metadataRevision: "old" },
    { settingsVersion: 6 },
  ]) {
    assert.equal(await renderHostedTranscript(read, { ...m, ...bad } as typeof m, m.work), null);
  }
  sql.prepare("UPDATE transcripts SET raw_markdown=?").run("edited same rev");
  assert.equal(await renderHostedTranscript(read, m, m.work), null);
});
test("current commitments are read again; a legitimate metadata or policy change needs a new preview", async (t) => {
  const { att, who, read, sql } = await fixture(t);
  const m = await inspectHostedTranscript(read, who);
  assert.ok(m);
  sql.prepare("UPDATE transcripts SET title=?").run("edited");
  assert.equal(await renderHostedTranscript(read, m, m.work), null);
  att.titleSha256 = await sha256("edited");
  const fresh = await inspectHostedTranscript(read, who);
  assert.ok(fresh);
  assert.deepEqual(fresh.work, m.work);
  assert.notEqual(fresh.metadataRevision, m.metadataRevision);
  assert.equal(await renderHostedTranscript(read, m, m.work), null);
  assert.equal(
    await renderHostedTranscript(
      async () => ({ ...att, inheritedClasses: ["transcripts", "mail"] }),
      fresh,
      fresh.work,
    ),
    null,
  );
});
test("invalid dates, settings, size or empty content never emit a prompt", async (t) => {
  for (const bad of [
    { raw_markdown: "\t \n" },
    { raw_markdown: "\u0085" },
    { raw_markdown: "🪴".repeat(2050) },
    { raw_markdown: "\u0000".repeat(8000) },
    { title: "title 2026/02/30" },
    { modified_time: "2026-02-30T00:00:00Z" },
    { modified_time: "invalid" },
    { modified_time: "2026-01-01T24:00:00Z" },
    { data_json: "[]" },
    { data_json: "{bad" },
    { data_json: JSON.stringify({ user: { timezone: "Mars" } }) },
    { data_json: JSON.stringify({ user: { name: "\ufeffNoa" } }) },
    { version: 0 },
  ]) {
    const { read, who } = await fixture(t, 0, bad);
    assert.equal(await inspectHostedTranscript(read, who), null);
  }
});

test("stored settings match the Python type and timezone boundary without affecting quoted numerals", async (t) => {
  for (const sample of settingsCases) {
    const { read, who } = await fixture(t, 0, { data_json: sample.data_json });
    const manifest = await inspectHostedTranscript(read, who);
    assert.equal(manifest?.messageSha256 ?? null, sample.message_sha256, sample.label);
  }
});
