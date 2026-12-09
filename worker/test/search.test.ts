import assert from "node:assert/strict";
import { test } from "node:test";
import { index, rank, type SearchDoc, wordScore } from "../../shared/search.ts";

const tasks: SearchDoc[] = [
  { id: "T-001", title: "Review the onboarding checklist", project: "HR", notes: "" },
  { id: "T-002", title: "Fix flaky payment webhook tests", project: "Billing", notes: "Stripe retries" },
  { id: "T-012", title: "Prepare quarterly report", project: "Finance", notes: "Numbers from the dashboard" },
  { id: "T-020", title: "Café menu update", project: "", notes: "" },
  { id: "T-031", title: "Reply to Jordan about the briefing schedule", project: "", notes: "", source_id: "PROJ-42" },
];

const ids = (q: string) => rank(q, tasks, index).map((t) => t.id);

test("exact and prefix words match", () => {
  assert.deepEqual(ids("quarterly report"), ["T-012"]);
  assert.deepEqual(ids("onboard"), ["T-001"]);
});

test("typos and swapped letters still match", () => {
  assert.deepEqual(ids("quartrly"), ["T-012"]);
  assert.deepEqual(ids("paymnet webhok"), ["T-002"]);
  assert.deepEqual(ids("brifing"), ["T-031"]);
});

test("a typo in a half-typed word still matches", () => {
  assert.deepEqual(ids("onbaord"), ["T-001"]);
  assert.deepEqual(ids("brifi"), ["T-031"]);
});

test("every word has to match somewhere", () => {
  assert.deepEqual(ids("payment report"), []);
  assert.deepEqual(ids("report finance"), ["T-012"]);
});

test("notes, projects and source keys are searched", () => {
  assert.deepEqual(ids("stripe"), ["T-002"]);
  assert.deepEqual(ids("billing"), ["T-002"]);
  assert.deepEqual(ids("proj-42"), ["T-031"]);
});

test("IDs match in any common form", () => {
  for (const q of ["T-012", "t12", "T012"]) assert.deepEqual(ids(q), ["T-012"], q);
});

test("accents and case are ignored", () => {
  assert.deepEqual(ids("CAFE"), ["T-020"]);
});

test("short words are not fuzzed, so they do not match everything", () => {
  assert.equal(wordScore("fix", "mix"), 0);
  assert.ok(wordScore("fix", "fixes") > 0);
});

test("title matches rank above note matches", () => {
  const docs: SearchDoc[] = [
    { id: "T-100", title: "Call the vendor", project: "", notes: "dashboard numbers" },
    { id: "T-101", title: "Dashboard redesign", project: "", notes: "" },
  ];
  assert.deepEqual(
    rank("dashboard", docs, index).map((t) => t.id),
    ["T-101", "T-100"],
  );
});

test("an empty query keeps the list unchanged", () => {
  assert.equal(rank("  ", tasks, index), tasks);
});

test("searching 3000 tasks stays fast", () => {
  const big: SearchDoc[] = Array.from({ length: 3000 }, (_, i) => ({
    id: `T-${i}`,
    title: `Follow up on item ${i} with the platform team about deployment ${i % 37}`,
    project: `Project ${i % 11}`,
    notes: "Some longer notes about the context of this request and what was agreed in the meeting. ".repeat(4),
  }));
  const docs = new Map(big.map((d) => [d, index(d)]));
  const doc = (d: SearchDoc) => docs.get(d) ?? index(d);
  rank("deploymnet platfrom", big, doc);
  const t0 = performance.now();
  const found = rank("deploymnet platfrom", big, doc);
  const ms = performance.now() - t0;
  assert.equal(found.length, 3000);
  assert.ok(ms < 100, `took ${ms.toFixed(1)} ms`);
});
