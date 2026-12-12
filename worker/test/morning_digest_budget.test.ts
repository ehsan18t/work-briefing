import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { tickNotificationsForUser } from "../src/notify.ts";
import type { User } from "../src/users.ts";
import { workspace } from "./money_fixture.ts";

function fixture(t: TestContext, failOnce?: "brief" | "send") {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  const start = Date.parse("2026-12-01T03:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  Object.assign(settings.notifications, {
    enabled: true,
    morning_digest: true,
    money_bill_alerts: false,
    money_weekly_digest: false,
    morning_time: "09:00",
    quiet_start: "22:00",
    quiet_end: "08:00",
  });
  const budget = { used: 0, limit: 0 };
  const attempts: string[] = [];
  const record = (name: string) => attempts.push(`${name}:${budget.used}`);
  const { many, all, run } = db;
  db.many = async (stmts) => {
    if (stmts[0]?.sql.includes("FROM tasks")) {
      record("brief");
      if (failOnce === "brief") {
        failOnce = undefined;
        throw new Error("synthetic brief failure");
      }
    } else record("read");
    return many(stmts);
  };
  db.all = (query, args) => {
    record("claim");
    return all(query, args);
  };
  db.run = (query, args) => {
    record("release");
    return run(query, args);
  };
  t.mock.method(globalThis, "fetch", async () => {
    record("send");
    if (failOnce === "send") {
      failOnce = undefined;
      return Response.json({ ok: false }, { status: 503 });
    }
    return Response.json({ ok: true });
  });
  const env = { TELEGRAM_BOT_TOKEN: "fixture" } as Env;
  const claimed = () =>
    Boolean(sql.prepare("SELECT 1 FROM notification_log WHERE dedup_key = 'digest:morning:2026-12-01'").get());
  async function tick(remaining: number, minute = 0) {
    budget.used = 0;
    budget.limit = remaining + 1; // Initial batched read precedes the digest.
    attempts.length = 0;
    await tickNotificationsForUser(env, db, {} as User, "chat", settings, {}, start + minute * 60_000, false, budget);
    assert.equal(budget.used, attempts.length);
    assert.ok(budget.used <= budget.limit);
    return attempts;
  }
  return { tick, claimed, settings };
}

const success = ["read:1", "claim:2", "brief:3", "send:4"];

test("morning digest needs four remaining units, spends three on success, then skips duplicates", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.tick(3), ["read:1"]);
  assert.equal(f.claimed(), false);
  assert.deepEqual(await f.tick(4), success);
  assert.equal(f.claimed(), true);
  assert.deepEqual(await f.tick(4, 1), ["read:1"]);
});

for (const failure of ["brief", "send"] as const) {
  test(`morning digest charges the release after ${failure} failure and retries the next minute`, async (t) => {
    const f = fixture(t, failure);
    const expected = failure === "brief" ? ["read:1", "claim:2", "brief:3", "release:4"] : [...success, "release:5"];
    assert.deepEqual(await f.tick(4), expected);
    assert.equal(f.claimed(), false);
    assert.deepEqual(await f.tick(4, 1), success);
    assert.equal(f.claimed(), true);
  });
}

test("quiet hours still suppress the morning digest", async (t) => {
  const f = fixture(t);
  f.settings.notifications.quiet_end = "10:00";
  assert.deepEqual(await f.tick(4), ["read:1"]);
  assert.equal(f.claimed(), false);
});
