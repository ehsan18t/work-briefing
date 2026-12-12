import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { syncCalendarLive } from "../src/calendar_sync.ts";
import { b64url, sha256 } from "../src/crypto.ts";
import { saveConnection } from "../src/google.ts";
import { tickNotificationsForUser } from "../src/notify.ts";
import { brief } from "../src/tasks.ts";
import type { User } from "../src/users.ts";
import { workspace } from "./money_fixture.ts";

const now = Date.parse("2026-12-01T08:12:00Z");
const event = {
  id: "shared",
  recurringEventId: "repeat",
  summary: "A",
  start: { dateTime: "2026-12-01T08:22:00Z" },
  end: { dateTime: "2026-12-01T08:42:00Z" },
};
const replacement = { ...event, summary: "B" };

function fixture(t: TestContext, calendar = "primary") {
  const { sql, db, settings } = workspace();
  t.after(() => sql.close());
  Object.assign(settings.calendar, { enabled: true, calendar_ids: [calendar] });
  Object.assign(settings.notifications, {
    enabled: true,
    calendar_change_alerts: true,
    meeting_reminders: true,
    meeting_minutes_before: [10],
    meeting_context_on_first: false,
    quiet_start: "",
    quiet_end: "",
  });
  const env = { APP_KEY: b64url(new Uint8Array(32)), TELEGRAM_BOT_TOKEN: "fixture" } as Env;
  const user = { id: "fixture", email: "fixture@example.test" } as User;
  const connect = (name: string, switching = false) =>
    saveConnection(env, db, user, "fixture", "", `${name}@example.test`, switching);
  const epoch = () => sql.prepare("SELECT value FROM sync_state WHERE key='calendar_epoch'").get()?.value;
  const receipt = () => sql.prepare("SELECT value FROM meta WHERE key='snapshot_write_token'").get()?.value;
  const cache = () => ({
    access: {
      token: "fixture",
      generation: Number(sql.prepare("SELECT generation FROM google_connection").get()?.generation),
    },
  });
  const rows = () => sql.prepare("SELECT * FROM raw_items ORDER BY rowid").all();
  const calls = { items: [event], reads: [] as string[], sends: 0, missing: false };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.startsWith("https://api.telegram.org/")) {
      calls.sends++;
      return Response.json({ ok: true });
    }
    if (url.includes("/events?")) return Response.json({ items: calls.items });
    calls.reads.push(url);
    return calls.missing ? new Response(null, { status: 404 }) : Response.json(calls.items[0]);
  });
  return {
    sql,
    db,
    connect,
    epoch,
    receipt,
    rows,
    calls,
    sync: () => syncCalendarLive(env, db, user, settings, "chat", cache(), now),
    tick: () => tickNotificationsForUser(env, db, user, "chat", settings, cache(), now),
    upcoming: async () => (await brief(db, settings, now)).upcoming_meetings.map((m) => m.title),
  };
}

test("switch clears the live baseline, not history; repeated keys and claims belong to each epoch", async (t) => {
  const f = fixture(t);
  f.sql.exec("INSERT INTO meta(key,value) VALUES('snapshot_write_token','old-pull')");
  await f.connect("a");
  await f.sync();
  await f.tick();
  assert.equal(f.calls.sends, 1);
  const history = f.rows();
  assert.equal(history[0]?.source_key, "calendar:primary:shared");
  assert.equal(history[0]?.thread_id, "repeat");
  await f.connect("a");
  assert.equal(f.epoch(), undefined);
  assert.equal(f.receipt(), "old-pull");
  await f.connect("b", true);
  const receipt = String(f.receipt());
  assert.match(receipt, /^[a-f0-9]{32}$/);
  const epoch = String(f.epoch());
  assert.match(epoch, /^[a-f0-9]{32}$/);
  f.calls.items = [];
  f.calls.reads = [];
  await f.sync();
  await f.tick();
  assert.deepEqual(await f.upcoming(), []);
  assert.deepEqual(f.calls.reads, []);
  assert.deepEqual(f.rows(), history);
  f.calls.items = [replacement];
  await f.sync();
  assert.equal(f.calls.sends, 1);
  const prefix = `calendar@${epoch}:${await sha256("primary")}:`;
  assert.equal(f.rows()[1]?.source_key, `${prefix}shared`);
  assert.equal(f.rows()[1]?.thread_id, `${prefix}series:repeat`);
  await f.tick();
  assert.equal(f.calls.sends, 2);
  await f.connect("b");
  assert.equal(f.epoch(), epoch);
  assert.equal(f.receipt(), receipt);
  await f.tick();
  assert.equal(f.calls.sends, 2);
  assert.equal(f.calls.reads.length, 1);
  f.calls.items.push({ ...replacement, id: "extra" });
  await f.sync();
  await f.sync();
  assert.equal(f.calls.sends, 3);
  f.calls.items.pop();
  f.calls.missing = true;
  await f.sync();
  assert.match(String(f.calls.reads.at(-1)), /primary\/events\/extra$/);
  assert.equal(f.calls.sends, 4);
  assert.deepEqual(f.rows()[0], history[0]);
  const before = f.rows();
  await f.connect("a", true);
  assert.notEqual(f.epoch(), epoch);
  assert.notEqual(f.receipt(), receipt);
  f.calls.items = [event];
  await f.sync();
  assert.equal(f.calls.sends, 4);
  assert.deepEqual(f.rows().slice(0, before.length), before);
  assert.equal(f.rows().length, before.length + 1);
});

test("calendar switch and epoch commit together or not at all", async (t) => {
  const f = fixture(t);
  await f.connect("a");
  f.sql.exec("CREATE TRIGGER fail BEFORE UPDATE ON google_connection BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  await assert.rejects(f.connect("b", true), /fixture/);
  assert.equal(f.epoch(), undefined);
  assert.equal(f.receipt(), undefined);
  assert.equal(f.sql.prepare("SELECT email FROM google_connection").get()?.email, "a@example.test");
});

test("filter stale evidence before both limits; calendar ID stays in the container, not the new key", async (t) => {
  const calendar = "team@example.test";
  const f = fixture(t, calendar);
  await f.connect("a");
  f.calls.items = Array.from({ length: 125 }, (_, i) => ({
    ...event,
    id: String(i),
    start: { dateTime: "2026-12-01T08:21:00Z" },
  }));
  await f.sync();
  await f.connect("b", true);
  f.calls.items = [replacement];
  await f.sync();
  assert.equal(f.calls.sends, 0);
  assert.equal(f.calls.reads.length, 0);
  const row = f.rows().at(-1);
  assert.equal(row?.container, calendar);
  assert.equal(row?.source_key, `calendar@${f.epoch()}:${await sha256(calendar)}:shared`);
  const batch = t.mock.method(f.db, "many");
  assert.deepEqual(await f.upcoming(), ["B"]);
  await f.tick();
  assert.equal(f.calls.sends, 1);
  assert.equal(f.calls.reads.length, 1);
  assert.match(String(f.calls.reads[0]), /team%40example.test\/events\/shared$/);
  const queries = batch.mock.calls.flatMap((call) => call.arguments[0]).filter((s) => s.sql.includes("FROM raw_items"));
  assert.equal(queries.length, 2);
  for (const q of queries) {
    const plan = f.sql.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...(q.args ?? []));
    assert.match(plan.map((r) => r.detail).join(" "), /idx_raw_type_time .*item_timestamp>\? AND item_timestamp<\?/);
  }
});
