import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compareSort, type RankSettings, type RankTask, rank, rankWithPlan } from "../src/ranking.ts";

type Case = { task: RankTask; tier: string; reason: string; overdue: number };
const fixture = JSON.parse(readFileSync(new URL("./ranking.fixture.json", import.meta.url), "utf8")) as {
  tz: string;
  now: string;
  today: string;
  settings: RankSettings;
  cases: Case[];
};
const now = Date.parse(fixture.now);

test("the Worker ranks every fixture exactly as core/ranking.py does", () => {
  for (const c of fixture.cases) {
    const r = rank(c.task, fixture.settings, fixture.today, fixture.tz, now);
    assert.deepEqual(
      { id: c.task.id, tier: r.tier, reason: r.reason, overdue: r.overdue },
      {
        id: c.task.id,
        tier: c.tier,
        reason: c.reason,
        overdue: c.overdue,
      },
    );
  }
});

const plain = fixture.cases[0]?.task as RankTask;

test("a plan for today raises a later task to Today with a reason", () => {
  const r = rankWithPlan({ ...plain, planned_date: fixture.today }, fixture.settings, fixture.today, fixture.tz, now);
  assert.equal(r.tier, "today");
  assert.equal(r.reason, "planned for today");
});

test("a future plan cannot hide an earlier deadline", () => {
  const t = { ...plain, due_date: "2026-12-05", planned_date: "2026-12-20" };
  assert.equal(rankWithPlan(t, fixture.settings, fixture.today, fixture.tz, now).tier, "now");
});

test("a future plan defers a today task without an earlier deadline", () => {
  const t = { ...plain, waiting_on_me: "Priya", planned_date: "2026-12-11" };
  const r = rankWithPlan(t, fixture.settings, fixture.today, fixture.tz, now);
  assert.equal(r.tier, "week");
  assert.match(r.reason, /^planned for /);
  const far = rankWithPlan(
    { ...plain, waiting_on_me: "Priya", planned_date: "2026-12-25" },
    fixture.settings,
    fixture.today,
    fixture.tz,
    now,
  );
  assert.equal(far.tier, "later");
});

test("app priority promotes urgent/high and demotes low, and follow-up reviews sort ahead of fresh ones", () => {
  assert.equal(
    rankWithPlan({ ...plain, priority: "urgent" }, fixture.settings, fixture.today, fixture.tz, now).tier,
    "now",
  );
  assert.equal(
    rankWithPlan({ ...plain, priority: "high" }, fixture.settings, fixture.today, fixture.tz, now).tier,
    "today",
  );
  assert.equal(
    rankWithPlan(
      { ...plain, waiting_on_me: "Priya", priority: "low" },
      fixture.settings,
      fixture.today,
      fixture.tz,
      now,
    ).tier,
    "later",
  );
  const followUp = rank(
    {
      ...plain,
      kind: "review",
      source_id: "review:a/b#2",
      waiting_on_me: "Marco",
      priority: "high",
      facts: { re_review: true },
    },
    fixture.settings,
    fixture.today,
    fixture.tz,
    now,
  );
  const fresh = rank(
    { ...plain, kind: "review", source_id: "review:a/b#1", waiting_on_me: "Marco", priority: "medium", facts: {} },
    fixture.settings,
    fixture.today,
    fixture.tz,
    now,
  );
  assert.equal(followUp.reason, "follow-up review");
  assert.ok(compareSort(followUp.sort, fresh.sort) < 0);
});

test("a stronger Now reason is kept when the plan is today", () => {
  const t = { ...plain, impact: "production", planned_date: fixture.today };
  const r = rankWithPlan(t, fixture.settings, fixture.today, fixture.tz, now);
  assert.deepEqual([r.tier, r.reason], ["now", "affects production"]);
});

test("every ranked item gets a readable reason", () => {
  for (const c of fixture.cases) {
    const r = rankWithPlan(c.task, fixture.settings, fixture.today, fixture.tz, now);
    if (r.tier !== "handed_off") assert.ok(r.reason, `${c.task.id} has no reason`);
  }
});
