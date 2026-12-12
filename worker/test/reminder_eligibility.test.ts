import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { tickNotificationsForUser } from "../src/notify.ts";
import type { User } from "../src/users.ts";
import { workspace } from "./money_fixture.ts";

const at = "2028-03-10T01:01:00.000Z";
const old = "2028-03-01T01:00:00.000Z";
const yesterday = "2028-03-09T01:00:00.000Z";

function fixture(t: TestContext, skipped: number) {
  const { db, sql, settings } = workspace();
  settings.user.timezone = "UTC";
  Object.assign(settings.notifications, { enabled: true, quiet_start: "22:00", quiet_end: "07:00" });
  const insert = sql.prepare(`INSERT INTO reminders(id, title, remind_at, repeat_rule, sent_at, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, 'created', 'updated')`);
  for (let i = 0; i < skipped; i++) insert.run(`old-${i}`, "Monthly", old, "monthly", old);
  const daily = (id: string) => insert.run(id, id, yesterday, "daily", yesterday);
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.telegram.org/botfixture/sendMessage");
    sent.push(JSON.parse(String(init.body)).text.split("\n")[0]);
    return Response.json({ ok: true });
  });
  async function tick(limit = 42) {
    const budget = { used: 0, limit };
    await tickNotificationsForUser(
      { TELEGRAM_BOT_TOKEN: "fixture" } as Env,
      db,
      { id: "fixture" } as User,
      "chat",
      settings,
      {},
      Date.parse(at),
      false,
      budget,
    );
    assert.ok(budget.used <= limit);
    return budget.used;
  }
  return { db, sql, daily, insert, tick, sent };
}

test("older ineligible rows and equal timestamps do not hide daily reminders; six claims per quiet tick", async (t) => {
  const f = fixture(t, 30);
  const ids = ["a", "b", "c", "d", "e", "f", "g"];
  for (const id of ids.toReversed()) f.daily(id);
  const alerts = ids.map((id) => `<b>Reminder</b>: ${id}`);
  await f.tick();
  assert.deepEqual(f.sent, alerts.slice(0, 6));
  await f.tick();
  await f.tick();
  assert.deepEqual(f.sent, alerts);
});

test("a short budget checkpoints ties, advances across ticks and resets for new earlier work", async (t) => {
  const f = fixture(t, 70);
  f.daily("later");
  assert.equal(await f.tick(2), 2);
  assert.deepEqual(f.sent, []);
  assert.equal(await f.tick(2), 2);
  await f.tick();
  assert.deepEqual(f.sent, ["<b>Reminder</b>: later"]);
  f.insert.run("early", "early", old, "daily", old);
  await f.tick();
  assert.deepEqual(f.sent, ["<b>Reminder</b>: later", "<b>Reminder</b>: early"]);
});

test("a lost recurring claim does not send, seed an anchor, or consume a delivery slot", async (t) => {
  const f = fixture(t, 21);
  for (const id of ["a", "b", "c", "d", "e", "f"]) f.daily(id);
  f.insert.run("once", "once", yesterday, "", null);
  const read = f.db.many.bind(f.db);
  t.mock.method(f.db, "many", async (...args: Parameters<typeof read>) => {
    const rows = await read(...args);
    f.sql.exec("UPDATE reminders SET sent_at = NULL, remind_at = '2030-01-01' WHERE id = 'a'");
    return rows;
  });
  await f.tick();
  assert.deepEqual(
    f.sent,
    ["b", "c", "d", "e", "f", "once"].map((id) => `<b>Reminder</b>: ${id}`),
  );
  assert.equal(f.sql.prepare("SELECT value FROM meta WHERE key = 'reminder-anchor:a'").get(), undefined);
});

test("a snoozed weekly reminder behind the first page still uses its original weekday", async (t) => {
  const f = fixture(t, 40);
  f.insert.run("weekly", "weekly", yesterday, "weekly", yesterday);
  f.sql.exec("INSERT INTO meta(key,value) VALUES ('reminder-anchor:weekly', '2028-03-03 01:00')");
  await f.tick();
  assert.deepEqual(f.sent, ["<b>Reminder</b>: weekly"]);
  assert.equal(
    f.sql.prepare("SELECT remind_at FROM reminders WHERE id='weekly'").get()?.remind_at,
    "2028-03-10T01:00:00.000Z",
  );
});

test("the scan has a fixed per-tick bound even with ample budget, then resumes", async (t) => {
  const f = fixture(t, 150);
  f.daily("tail");
  f.insert.run("once", "once", yesterday, "", null);
  assert.equal(await f.tick(), 7); // Four reads, checkpoint, one-time claim and send.
  assert.deepEqual(f.sent, ["<b>Reminder</b>: once"]);
  await f.tick();
  assert.deepEqual(f.sent, ["<b>Reminder</b>: once", "<b>Reminder</b>: tail"]);
});

test("a failed recurring send charges release and retries as newly due", async (t) => {
  const f = fixture(t, 0);
  f.daily("retry");
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: false }, { status: 503 }), { times: 1 });
  assert.equal(await f.tick(4), 4);
  assert.equal(f.sql.prepare("SELECT sent_at FROM reminders WHERE id = 'retry'").get()?.sent_at, null);
  await f.tick();
  assert.deepEqual(f.sent, ["<b>Reminder</b>: retry"]);
});

test("a paused short tick cannot rewind the next tick's checkpoint between batch statements", async (t) => {
  const f = fixture(t, 300);
  const checkpoint = () => f.sql.prepare("SELECT value FROM meta WHERE key = 'reminders:recurring-scan'").get()?.value;
  const read = f.db.many.bind(f.db);
  let advanced: unknown;
  t.mock.method(
    f.db,
    "many",
    async ([due, recurring, ...rest]: Parameters<typeof read>[0]) => {
      assert.ok(due && recurring);
      const rows = await read([due, recurring]);
      await f.tick();
      advanced = checkpoint();
      return [...rows, ...(await read(rest))];
    },
    { times: 1 },
  );
  await f.tick(2);
  assert.ok(advanced);
  assert.equal(checkpoint(), advanced);
});

test("an empty page resets its exact checkpoint before the next sweep", async (t) => {
  const f = fixture(t, 32);
  await f.tick(2);
  f.insert.run("earlier", "earlier", old, "daily", old);
  assert.equal(await f.tick(), 2);
  assert.deepEqual(f.sent, []);
  await f.tick();
  assert.deepEqual(f.sent, ["<b>Reminder</b>: earlier"]);
});
