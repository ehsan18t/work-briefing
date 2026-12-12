import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { buildCalendarPayload, type TokenCache } from "../src/calendar_sync.ts";
import { tickNotificationsForUser } from "../src/notify.ts";
import type { User } from "../src/users.ts";
import { workspace } from "./money_fixture.ts";

const event = {
  id: "weekly",
  summary: "Plan & review",
  start: { dateTime: "2026-12-01T08:22:00Z" },
  end: { dateTime: "2026-12-01T08:42:00Z" },
};
const cached = buildCalendarPayload(event, "", null);
const start = Date.parse(cached.start);
const warning = "<b>Cached calendar time, not verified</b>\n";

function fixture(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  sql.exec("UPDATE google_connection SET generation = 7, status = 'connected'");
  sql
    .prepare(`INSERT INTO raw_items(source_key,source_type,container,item_timestamp,modified_token,payload_json,fetched_at)
    VALUES('calendar:primary:weekly','calendar','primary',?,'original',?,?)`)
    .run(cached.start, JSON.stringify(cached), cached.start);
  settings.calendar.enabled = true;
  Object.assign(settings.notifications, {
    enabled: true,
    calendar_change_alerts: false,
    meeting_reminders: true,
    meeting_minutes_before: [10, 5],
    meeting_context_on_first: false,
    quiet_start: "13:00",
    quiet_end: "16:00",
  });
  const env = { TELEGRAM_BOT_TOKEN: "fixture" } as Env;
  const user = { email: "fixture@example.test" } as User;
  const cache: TokenCache = { access: { token: "fixture", generation: 7 } };
  const budget = { used: 0, limit: 50 };
  const messages: string[] = [];
  const provider = { reads: 0, response: () => Response.json(event) };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.startsWith("https://api.telegram.org/")) {
      messages.push(JSON.parse(String(init.body)).text);
      return Response.json({ ok: true });
    }
    provider.reads++;
    return provider.response();
  });
  const row = () => sql.prepare("SELECT * FROM raw_items").get();
  return {
    settings,
    cache,
    budget,
    messages,
    provider,
    row,
    original: row(),
    replace: () => sql.exec("UPDATE google_connection SET generation = 8"),
    claims: () => sql.prepare("SELECT dedup_key FROM notification_log").all(),
    tick: (minutes = 10) =>
      tickNotificationsForUser(env, db, user, "chat", settings, cache, start - minutes * 60_000, false, budget),
  };
}

test("cached first and later reminders lead with the warning, even in quiet hours; one read per due offset", async (t) => {
  const f = fixture(t);
  f.provider.response = () => new Response(null, { status: 503 });
  for (const minutes of [11, 10, 9, 8, 5, 4]) await f.tick(minutes);
  assert.equal(f.provider.reads, 2);
  assert.equal(f.messages.length, 2);
  assert.ok(f.messages[0]?.startsWith(`${warning}<b>Meeting in 10 min:</b> Plan &amp; review`));
  assert.ok(f.messages[1]?.startsWith(`${warning}<b>Starting in 5 min:</b> Plan &amp; review`));
  assert.equal(f.claims().length, 2);
  assert.deepEqual(f.row(), f.original);
});

for (const reason of [
  "disabled",
  "token",
  "budget",
  "offline",
  "invalid JSON",
  "missing start",
  "invalid time",
  "wrong event",
  "bad end",
]) {
  test(`cached reminder without modifying calendar history: ${reason}`, async (t) => {
    const f = fixture(t);
    switch (reason) {
      case "disabled":
        f.settings.calendar.enabled = false;
        break;
      case "token":
        delete f.cache.access;
        f.cache.failed = true;
        break;
      case "budget":
        f.budget.limit = 5;
        break;
      case "offline":
        f.provider.response = () => {
          throw Error("offline");
        };
        break;
      case "invalid JSON":
        f.provider.response = () => new Response("{");
        break;
      case "missing start":
        f.provider.response = () => Response.json({ summary: "ignore me" });
        break;
      case "invalid time":
        f.provider.response = () => Response.json({ ...event, start: { dateTime: "2026-11-31T08:22:00Z" } });
        break;
      case "wrong event":
        f.provider.response = () => Response.json({ ...event, id: "other" });
        break;
      case "bad end":
        f.provider.response = () => Response.json({ ...event, end: event.start });
        break;
    }
    await f.tick();
    assert.equal(f.provider.reads, ["disabled", "token", "budget"].includes(reason) ? 0 : 1);
    assert.equal(f.messages.length, 1);
    assert.ok(f.messages[0]?.startsWith(warning));
    assert.deepEqual(f.row(), f.original);
    assert.ok(f.budget.used <= f.budget.limit);
  });
}

test("live verification keeps the normal heading for unchanged and updated events", async (t) => {
  const f = fixture(t);
  await f.tick();
  f.provider.response = () => Response.json({ ...event, summary: "Updated" });
  await f.tick(5);
  assert.match(f.messages[0] ?? "", /^<b>Meeting in 10 min:<\/b> Plan &amp; review/);
  assert.match(f.messages[1] ?? "", /^<b>Starting in 5 min:<\/b> Updated/);
  assert.equal(f.provider.reads, 2);
});

for (const [reason, response] of Object.entries({
  missing: () => new Response(null, { status: 404 }),
  gone: () => new Response(null, { status: 410 }),
  cancelled: () => Response.json({ status: "cancelled" }),
  declined: () => Response.json({ ...event, attendees: [{ self: true, responseStatus: "declined" }] }),
  moved: () => Response.json({ ...event, start: { dateTime: "2026-12-01T08:32:00Z" } }),
  allDay: () => Response.json({ ...event, start: { date: "2026-12-01" }, end: { date: "2026-12-02" } }),
})) {
  test(`no meeting reminder after verification: ${reason}`, async (t) => {
    const f = fixture(t);
    f.provider.response = response;
    await f.tick();
    assert.equal(f.provider.reads, 1);
    assert.deepEqual(f.messages, []);
    assert.deepEqual(f.claims(), []);
    assert.notDeepEqual(f.row(), f.original);
  });
}

test("connection replacement during malformed read prevents fallback, claim and history changes", async (t) => {
  const f = fixture(t);
  f.provider.response = () => {
    f.replace();
    return Response.json({});
  };
  await f.tick();
  assert.equal(f.provider.reads, 1);
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.claims(), []);
  assert.deepEqual(f.row(), f.original);
});

test("a moved start without an end still suppresses a reminder without replacing the cache", async (t) => {
  const f = fixture(t);
  f.provider.response = () => Response.json({ start: { dateTime: "2026-12-01T09:22:00Z" } });
  await f.tick();
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.claims(), []);
  assert.deepEqual(f.row(), f.original);
});

for (const boundary of ["start", "end", "both"]) {
  test(`offsetless ${boundary} with a named zone cannot verify or replace the cached time`, async (t) => {
    const f = fixture(t);
    f.provider.response = () =>
      Response.json({
        ...event,
        summary: "Unverified change",
        start: boundary === "end" ? event.start : { dateTime: "2026-12-01T08:22:00", timeZone: "Asia/Dhaka" },
        end: boundary === "start" ? event.end : { dateTime: "2026-12-01T08:42:00", timeZone: "Asia/Dhaka" },
      });
    await f.tick();
    assert.equal(f.provider.reads, 1);
    assert.equal(f.messages.length, 1);
    assert.ok(f.messages[0]?.startsWith(`${warning}<b>Meeting in 10 min:</b> Plan &amp; review`));
    assert.deepEqual(f.row(), f.original);
  });
}

test("explicit numeric offsets verify the same instant", async (t) => {
  const f = fixture(t);
  f.provider.response = () =>
    Response.json({
      ...event,
      summary: "Verified change",
      start: { dateTime: "2026-12-01T14:22:00+06:00" },
      end: { dateTime: "2026-12-01T14:42:00+06:00" },
    });
  await f.tick();
  assert.match(f.messages[0] ?? "", /^<b>Meeting in 10 min:<\/b> Verified change/);
  assert.notDeepEqual(f.row(), f.original);
});

test("a live sub-minute change shows the verified minute but keeps the cached occurrence key", async (t) => {
  const f = fixture(t);
  f.provider.response = () => Response.json({ ...event, start: { dateTime: "2026-12-01T08:21:59Z" } });
  await f.tick();
  await f.tick(9);
  assert.equal(f.provider.reads, 1);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0] ?? "", /^<b>Meeting in 10 min:.*\n<i>.*2:21 PM<\/i>/);
  assert.equal(f.claims()[0]?.dedup_key, `meeting:calendar:primary:weekly:${start}:10`);
});

for (const boundary of ["start", "end"] as const) {
  test(`conflicting date and dateTime at ${boundary} keep the cached clock and history`, async (t) => {
    const f = fixture(t);
    f.provider.response = () =>
      Response.json({
        ...event,
        summary: "Ambiguous change",
        [boundary]: { ...event[boundary], date: "2026-12-02" },
      });
    await f.tick();
    assert.equal(f.provider.reads, 1);
    assert.equal(f.messages.length, 1);
    assert.ok(f.messages[0]?.startsWith(`${warning}<b>Meeting in 10 min:</b> Plan &amp; review`));
    assert.match(f.messages[0] ?? "", /2:22 PM/);
    assert.deepEqual(f.row(), f.original);
  });
}
