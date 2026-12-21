import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateHostedTranscript } from "../src/ai_transcript_validate.ts";

// Generated with the actual Python jobs.hosted_transcript._bounded_yaml and
// parsed as data; canonical Worker JSON does not promise PyYAML's whitespace.
const cases = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/ai/hosted_transcript_validation.json", import.meta.url), "utf8"),
);
for (const sample of cases.cases) {
  test(`Python V3 conformance: ${sample.name}`, async () => {
    const result = await validateHostedTranscript({ sourceId: cases.sourceId, body: sample.body, reply: sample.reply });
    assert.deepEqual(result === null ? null : JSON.parse(result), sample.expected);
  });
}

const minimal =
  "file_id: f\nsummary: A summary\ndecisions: []\nmy_action_items: []\nwaiting_on_others: []\nopen_questions: []";
const validate = (reply: string, body = "Kai: Take this.") => validateHostedTranscript({ sourceId: "f", body, reply });
test("one document; aliases, tags, merge keys, YAML directives and extra sections are never permitted", async () => {
  for (const raw of [
    `${minimal}\n---\n${minimal}`,
    `%YAML 1.1\n---\n${minimal}`,
    minimal.replace("summary: A summary", "summary: &note A summary"),
    minimal.replace("summary: A summary", "summary: !!str A summary"),
    minimal.replace("summary: A summary", "x: &note A summary\nsummary: *note"),
    `${minimal}\n<<: {summary: changed}`,
    `${minimal}\nstatus: done`,
    `\`\`\`${minimal}\`\`\`\n\`\`\`yaml\n${minimal}\n\`\`\``,
    minimal.replace("summary: A summary", 'summary: "\\uD800"'),
    minimal.replace("summary: A summary", "summary: 2026-12-09"),
  ])
    assert.equal(await validate(raw), null);
});
test("closed on malformed and oversized input and nested/non-string keys; no parser errors escape", async () => {
  for (const raw of [
    "",
    "a: [",
    " ".repeat(32769),
    minimal.replace("decisions: []", `decisions: ${"[".repeat(16)}x${"]".repeat(16)}`),
    `${minimal}\n? [k]\n: xx`,
    minimal.replace("my_action_items: []", "my_action_items: [{task: take it}]"),
  ])
    assert.equal(await validate(raw), null);
  assert.equal(await validate(minimal, "x".repeat(8193)), null);
  assert.equal(await validate(minimal, ""), null);
});
test("stable field order (including due and labels); never write any provider/YAML metadata", async () => {
  const a = await validate(minimal);
  assert.ok(a);
  assert.equal(await validate(minimal.split("\n").reverse().join("\n")), a);
  assert.deepEqual(Object.keys(JSON.parse(a)), [
    "file_id",
    "summary",
    "decisions",
    "my_action_items",
    "waiting_on_others",
    "open_questions",
  ]);
});

test("NEL cannot change during the legacy YAML round trip; Unicode separators are escaped", async () => {
  assert.equal(await validate(minimal.replace("summary: A summary", 'summary: "before\\Nafter"')), null);
  const result = await validate(minimal.replace("summary: A summary", 'summary: "before\\Pafter\\Ldone"'));
  assert.ok(result);
  assert.equal(/\u2029|\u2028/u.test(result), false);
  assert.equal(JSON.parse(result).summary, "before\u2029after\u2028done");
});

test("an in-budget reply cannot overflow the legacy limit after YAML expands apostrophes", async () => {
  const reply = minimal.replace("summary: A summary", `summary: "Status: ${"I'm here. ".repeat(3150)}"`);
  assert.ok(reply.length < 32768);
  assert.equal(await validate(reply), null);
});

test("mixed scanner semantics after an escaped physical continuation are rejected", async () => {
  const danglingContinuation = ['summary: "before' + "\\", "", '  after"'].join("\n");
  assert.equal(await validate(minimal.replace("summary: A summary", danglingContinuation)), null);
});
