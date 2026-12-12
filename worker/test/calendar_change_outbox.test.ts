import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { buildCalendarPayload, syncCalendarLive, verifyCalendarEventLive } from "../src/calendar_sync.ts";
import type { User } from "../src/users.ts";
import { workspace } from "./money_fixture.ts";

const now = Date.parse("2026-12-01T08:12:00Z");
const key = "calendar:primary:plan";
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const event = (minutes: number) => ({
  id: "plan",
  summary: "Private title",
  start: { dateTime: at(minutes) },
  end: { dateTime: at(minutes + 30) },
  hangoutLink: "https://example.invalid/private",
  attendees: [{ displayName: "Private guest" }],
});

function fixture(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  const cached = buildCalendarPayload(event(10), "", null);
  sql.exec("UPDATE google_connection SET generation = 7, status = 'connected'");
  sql
    .prepare(`INSERT INTO raw_items(source_key,source_type,container,item_timestamp,modified_token,payload_json,fetched_at)
    VALUES(?,'calendar','primary',?,'original',?,?)`)
    .run(key, cached.start, JSON.stringify(cached), cached.start);
  Object.assign(settings.calendar, { enabled: true, calendar_ids: ["primary"] });
  Object.assign(settings.notifications, {
    enabled: true,
    calendar_change_alerts: true,
    quiet_start: "",
    quiet_end: "",
  });
  const env = { TELEGRAM_BOT_TOKEN: "fixture" } as Env;
  const user = { email: "fixture@example.test" } as User;
  const cache = { access: { token: "fixture", generation: 7 } };
  const calls = {
    next: event(40) as Record<string, unknown>,
    chat: "fixture-recipient",
    messages: [] as string[],
    send: () => Response.json({ ok: true }),
  };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.startsWith("https://api.telegram.org/")) {
      calls.messages.push(JSON.parse(String(init.body)).text);
      return calls.send();
    }
    assert.ok(url.startsWith("https://www.googleapis.com/calendar/"));
    return Response.json(url.includes("/events?") ? { items: [calls.next] } : calls.next);
  });
  const payload = () => JSON.parse(String(sql.prepare("SELECT payload_json FROM raw_items").get()?.payload_json));
  return {
    db,
    sql,
    settings,
    calls,
    cache,
    payload,
    pending: () => sql.prepare("SELECT value FROM meta WHERE key GLOB 'calendar-change:v1:*'").all(),
    receipt: () => sql.prepare("SELECT sent_at FROM notification_log").get()?.sent_at,
    verify: (budget = { used: 0, limit: 5 }) =>
      verifyCalendarEventLive(env, db, user, settings, calls.chat, key, payload(), cache, now, budget, 7),
    sync: (minutes = 5, budget = { used: 0, limit: 42 }) =>
      syncCalendarLive(env, db, user, settings, calls.chat, cache, now + minutes * 60_000, budget),
  };
}

for (const reason of ["timeout", "429", "503", "408"]) {
  test(`verification ${reason}: atomic change survives unchanged periodic results and sends once on recovery`, async (t) => {
    const f = fixture(t);
    f.calls.send = () => {
      if (reason === "timeout") throw Error("timeout");
      return new Response(null, { status: Number(reason) });
    };
    const budget = { used: 0, limit: 5 };
    assert.equal((await f.verify(budget)).stillValid, false);
    assert.equal(budget.used, 5);
    assert.equal(f.payload().start, at(40));
    assert.equal(f.pending().length, 1);
    assert.doesNotMatch(JSON.stringify(f.pending()), /Private|https|fixture|guest|token/i);
    assert.equal(f.receipt(), undefined);
    f.calls.send = () => Response.json({ ok: true });
    await Promise.all([f.sync(), f.sync()]);
    await f.sync(10);
    assert.equal(f.calls.messages.length, 2);
    assert.match(f.calls.messages[1] ?? "", /Meeting rescheduled/);
    assert.equal(f.pending().length, 0);
    assert.doesNotMatch(String(f.receipt()), /pending/);
  });
}

test("retry a verified cancellation; no later reminder even after a lost release", async (t) => {
  const f = fixture(t);
  f.calls.next = { id: "plan", status: "cancelled" };
  f.calls.send = () => new Response(null, { status: 429 });
  f.db.run = async () => {
    throw Error("release unavailable");
  };
  await f.verify();
  assert.equal(f.payload().status, "cancelled");
  assert.match(String(f.receipt()), /pending/);
  f.calls.send = () => Response.json({ ok: true });
  await f.sync(1);
  assert.equal(f.calls.messages.length, 1);
  await f.sync(5);
  await f.sync(10);
  assert.equal(f.calls.messages.length, 2);
  assert.match(f.calls.messages[1] ?? "", /Meeting cancelled/);
  assert.equal(f.pending().length, 0);
});

test("failed outbox insert rolls back the exact event update before delivery", async (t) => {
  const f = fixture(t);
  f.sql.exec(`CREATE TRIGGER reject_intent BEFORE INSERT ON meta WHEN NEW.key GLOB 'calendar-change:v1:*'
    BEGIN SELECT RAISE(ABORT,'fixture'); END`);
  assert.equal((await f.verify()).stillValid, false);
  assert.equal(f.payload().start, at(10));
  assert.equal(f.pending().length, 0);
  assert.equal(f.calls.messages.length, 0);
});

for (const code of [400, 401, 403, 404]) {
  test(`explicit terminal failure ${code} consumes only the intended change`, async (t) => {
    const f = fixture(t);
    f.calls.send = () => Response.json({ ok: false, error_code: code });
    await f.verify();
    await f.sync();
    assert.equal(f.calls.messages.length, 1);
    assert.equal(f.pending().length, 0);
    assert.ok(f.receipt());
  });
}

for (const reason of ["disabled", "disconnected", "generation", "epoch", "recipient", "expired", "declined"]) {
  test(`${reason}: no retry to an invalid destination or for a stale change`, async (t) => {
    const f = fixture(t);
    f.calls.send = () => new Response(null, { status: 503 });
    await f.verify();
    if (reason === "disabled") f.settings.notifications.calendar_change_alerts = false;
    if (reason === "disconnected") f.sql.exec("UPDATE google_connection SET status='disconnected'");
    if (reason === "generation") {
      f.sql.exec("UPDATE google_connection SET generation=8");
      f.cache.access.generation = 8;
    }
    if (reason === "epoch")
      f.sql.exec("INSERT INTO sync_state VALUES('calendar_epoch','abcdabcdabcdabcdabcdabcdabcdabcd')");
    if (reason === "recipient") f.calls.chat = "another";
    if (reason === "declined") f.calls.next.attendees = [{ self: true, responseStatus: "declined" }];
    await f.sync(reason === "expired" ? 51 : 5);
    await f.sync(reason === "expired" ? 55 : 10);
    assert.equal(f.calls.messages.length, 1);
    if (reason !== "disconnected") assert.equal(f.pending().length, 0);
  });
}

test("a subsequent move supersedes pending verification, including after a late success", async (t) => {
  const f = fixture(t);
  f.calls.send = () => {
    f.sql.exec("UPDATE meta SET value = json_set(value,'$.nonce','newer') WHERE key GLOB 'calendar-change:v1:*'");
    return Response.json({ ok: true });
  };
  await f.verify();
  assert.match(String(f.pending()[0]?.value), /newer/);
  f.calls.next = event(70);
  f.calls.send = () => Response.json({ ok: true });
  await f.sync();
  await f.sync(10);
  assert.equal(f.calls.messages.length, 2);
  assert.equal(f.payload().start, at(70));
  assert.equal(f.pending().length, 0);
});

test("retry claim compares current payload even after a successful provider read", async (t) => {
  const f = fixture(t);
  f.calls.send = () => new Response(null, { status: 503 });
  await f.verify();
  const one = f.db.one;
  f.db.one = async (...args) => {
    f.sql.exec("UPDATE raw_items SET payload_json=json_set(payload_json,'$.my_rsvp','declined')");
    return one(...args);
  };
  await f.sync();
  assert.equal(f.calls.messages.length, 1);
  assert.equal(f.receipt(), undefined);
});

test("insufficient sync budget retains the marker and quiet hours defer non-imminent changes", async (t) => {
  const f = fixture(t);
  f.sql.prepare("UPDATE raw_items SET payload_json=?").run(JSON.stringify(buildCalendarPayload(event(200), "", null)));
  f.calls.next = event(300);
  Object.assign(f.settings.notifications, { quiet_start: "14:00", quiet_end: "15:00" });
  await f.verify();
  assert.equal(f.pending().length, 1);
  assert.equal(f.calls.messages.length, 0);
  await f.sync();
  assert.equal(f.calls.messages.length, 0);
  f.settings.calendar.calendar_ids = ["primary", "another", "third"];
  f.calls.next = { ...event(300) };
  const budget = { used: 0, limit: 6 };
  await f.sync(60, budget);
  assert.ok(budget.used <= budget.limit);
  assert.equal(f.pending().length, 1);
  assert.equal(f.calls.messages.length, 0);
  f.settings.calendar.calendar_ids = ["primary"];
  await f.sync(65);
  assert.equal(f.pending().length, 0);
  assert.equal(f.calls.messages.length, 1);
});

test("provider metadata edits do not delay delivery of a pending schedule change", async (t) => {
  const f = fixture(t);
  f.calls.send = () => new Response(null, { status: 503 });
  await f.verify();
  f.calls.next = {
    ...event(40),
    organizer: { displayName: "New organizer" },
    summary: "Updated title",
    status: "tentative",
  };
  f.calls.send = () => Response.json({ ok: true });
  await f.sync();
  assert.equal(f.calls.messages.length, 2);
  assert.match(f.calls.messages[1] ?? "", /Updated title/);
  assert.equal(f.pending().length, 0);
});

test("a later verification cannot overwrite a concurrent decline", async (t) => {
  const f = fixture(t);
  const tx = f.db.tx;
  f.db.tx = async (...args) => {
    f.sql.exec("UPDATE raw_items SET payload_json=json_set(payload_json,'$.my_rsvp','declined')");
    return tx(...args);
  };
  assert.equal((await f.verify()).stillValid, false);
  assert.equal(f.payload().my_rsvp, "declined");
  assert.equal(f.pending().length, 0);
  assert.equal(f.calls.messages.length, 0);
});

test("full outbox keeps the previous event rather than advancing without an intent", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 64; i++)
    f.sql.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(`calendar-change:v1:existing${i}`, "{}");
  assert.equal((await f.verify()).stillValid, false);
  assert.equal(f.payload().start, at(10));
  assert.equal(f.pending().length, 64);
  assert.equal(f.calls.messages.length, 0);
});
