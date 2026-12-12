import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { tickNotificationsForUser } from "../src/notify.ts";
import { completeReminder, getReminder, snoozeReminder } from "../src/reminders.ts";
import type { User } from "../src/users.ts";
import { workspace } from "./money_fixture.ts";

const due = "2028-03-10T01:00:00.000Z";
const at = "2028-03-10T01:01:00.000Z";
const later = "2028-03-10T02:00:00.000Z";

function failure(status: number, error_code: unknown = status, description = "private payload") {
  return Response.json({ ok: false, error_code, description }, { status });
}

function fixture(t: TestContext) {
  const { db, sql, settings } = workspace();
  settings.user.timezone = "UTC";
  Object.assign(settings.notifications, { enabled: true, quiet_start: "22:00", quiet_end: "07:00" });
  const insert = sql.prepare(`INSERT INTO reminders(id, title, remind_at, repeat_rule, sent_at, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, 'created', 'updated')`);
  const errors: unknown[][] = [];
  const sent: string[] = [];
  const responses: (() => Response | Promise<Response>)[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => errors.push(args));
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.telegram.org/botfixture/sendMessage");
    sent.push(String(init.body));
    return responses.shift()?.() ?? Response.json({ ok: true });
  });
  async function tick(iso = at, limit = 42) {
    const budget = { used: 0, limit };
    await tickNotificationsForUser(
      { TELEGRAM_BOT_TOKEN: "fixture" } as Env,
      db,
      { id: "fixture" } as User,
      "chat",
      settings,
      {},
      Date.parse(iso),
      false,
      budget,
    );
    assert.ok(budget.used <= limit);
    return budget.used;
  }
  const marker = () => sql.prepare("SELECT value FROM meta WHERE key = 'reminder-failure:r'").get()?.value;
  return { db, sql, insert, tick, errors, sent, responses, marker };
}

test("terminal rejection survives stale snapshots and repeated ticks, but not a new due time", async (t) => {
  const f = fixture(t);
  f.insert.run("r", "Private title", due, "", null);
  f.responses.push(() => failure(403));
  const read = f.db.many.bind(f.db);
  t.mock.method(
    f.db,
    "many",
    async (...args: Parameters<typeof read>) => {
      const rows = await read(...args);
      assert.equal(await f.tick(at, 4), 4);
      return rows;
    },
    { times: 1 },
  );
  assert.equal(await f.tick(), 2);
  assert.equal(await f.tick(), 1);
  assert.equal(f.sent.length, 1);
  const r = await getReminder(f.db, "r");
  assert.equal(r.sent_at, null);
  assert.equal(r.done_at, null);
  assert.equal(f.marker(), JSON.stringify({ remind_at: due, status: 403 }));
  assert.deepEqual(f.errors, [["reminder send failed", { disposition: "terminal", status: 403 }]]);
  await snoozeReminder(f.db, "r", "UTC", { remind_at: later });
  assert.equal(await f.tick(later), 3);
  assert.equal((await getReminder(f.db, "r")).sent_at, later);
});

test("transient, ambiguous and malformed failures retry, ignoring conflicting body codes", async (t) => {
  const f = fixture(t);
  f.insert.run("r", "Retry", due, "", null);
  f.responses.push(
    () => failure(408),
    () => failure(429),
    () => failure(500, 403),
    () => failure(200, "403"),
    () => {
      throw new Error("private");
    },
  );
  for (const status of [408, 429, 500, null, null]) {
    assert.equal(await f.tick(at, 4), 4);
    assert.equal(f.marker(), undefined);
    assert.equal((await getReminder(f.db, "r")).sent_at, null);
    assert.deepEqual(f.errors.at(-1), ["reminder send failed", { disposition: "retry", status }]);
  }
  assert.equal(await f.tick(), 3);
  assert.equal(await f.tick(), 1);
  assert.equal(f.sent.length, 6);
});

test("failed dispatch cannot consume a snooze, completion or replacement claim", async (t) => {
  const f = fixture(t);
  for (const id of ["a", "b", "c"]) f.insert.run(id, id, due, "", null);
  for (let i = 0; i < 3; i++)
    f.responses.push(async () => {
      const id = JSON.parse(f.sent.at(-1) ?? "")
        .text.split("\n")[0]
        .slice(-1);
      if (id === "a") await snoozeReminder(f.db, id, "UTC", { remind_at: later });
      if (id === "b") await completeReminder(f.db, id, "UTC");
      if (id === "c") f.sql.prepare("UPDATE reminders SET sent_at=? WHERE id='c'").run(later);
      return failure(403);
    });
  await f.tick();
  assert.equal((await getReminder(f.db, "a")).remind_at, later);
  assert.ok((await getReminder(f.db, "b")).done_at);
  assert.equal((await getReminder(f.db, "c")).sent_at, later);
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM meta WHERE key LIKE 'reminder-failure:%'").get()?.n, 0);
  assert.deepEqual(f.errors, Array(3).fill(["reminder send failed", { disposition: "superseded", status: 403 }]));
});

test("terminal recurrence keeps its anchor and replaces only one marker across cycles", async (t) => {
  const f = fixture(t);
  f.insert.run("r", "Daily", due, "daily", null);
  f.sql.exec("INSERT INTO meta(key,value) VALUES('reminder-anchor:r','2028-03-09 01:30')");
  f.responses.push(
    () => failure(200, 403),
    () => failure(401),
  );
  assert.equal(await f.tick(at, 4), 4);
  assert.equal(await f.tick(), 1);
  assert.equal(f.marker(), JSON.stringify({ remind_at: due, status: 403 }));
  const next = "2028-03-10T01:30:00.000Z";
  assert.equal(await f.tick(next, 4), 4);
  assert.equal(f.marker(), JSON.stringify({ remind_at: next, status: 401 }));
  assert.equal((await getReminder(f.db, "r")).sent_at, null);
  const tomorrow = "2028-03-11T01:30:00.000Z";
  assert.equal(await f.tick(tomorrow), 3);
  assert.equal((await getReminder(f.db, "r")).sent_at, tomorrow);
  assert.equal(f.sent.length, 3);
});

test("terminal rows leave the due window before LIMIT and the six-claim cap", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 24; i++) {
    f.insert.run(String(i), "Rejected", due, "", null);
    f.responses.push(() => failure(404));
  }
  f.insert.run("tail", "Healthy", at, "", null);
  for (let i = 0; i < 4; i++) assert.equal(await f.tick(), 19);
  assert.equal(await f.tick(), 3);
  assert.equal((await getReminder(f.db, "tail")).sent_at, at);
  assert.equal(f.sent.length, 25);
});

test("plain-text fallback gets the last word on delivery", async (t) => {
  const f = fixture(t);
  f.insert.run("r", "Fallback", due, "", null);
  f.responses.push(() => failure(400, 400, "can't parse entities"));
  await f.tick();
  assert.equal(f.sent.length, 2);
  assert.equal(JSON.parse(f.sent[1] ?? "").parse_mode, undefined);
  assert.equal(f.marker(), undefined);
  assert.equal((await getReminder(f.db, "r")).sent_at, at);
  await snoozeReminder(f.db, "r", "UTC", { remind_at: later });
  f.responses.push(
    () => failure(400, 400, "can't parse entities"),
    () => failure(400),
  );
  await f.tick(later);
  await f.tick(later);
  assert.equal(f.sent.length, 4);
  assert.equal(f.marker(), JSON.stringify({ remind_at: later, status: 400 }));
});
