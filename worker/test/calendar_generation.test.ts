import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { buildCalendarPayload, syncCalendarLive, verifyCalendarEventLive } from "../src/calendar_sync.ts";
import { tickNotificationsForUser } from "../src/notify.ts";
import type { User } from "../src/users.ts";
import { workspace } from "./money_fixture.ts";

const instant = Date.parse("2026-12-01T08:12:00Z");
const event = {
  id: "standup",
  summary: "Fixture standup",
  start: { dateTime: "2026-12-01T08:22:00Z" },
  end: { dateTime: "2026-12-01T08:42:00Z" },
};
const key = "calendar:primary:standup";
const cached = buildCalendarPayload(event, "", null);
const env = { TELEGRAM_BOT_TOKEN: "fixture" } as Env;
const user = { email: "fixture@example.test" } as User;

function fixture(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  sql.exec("UPDATE google_connection SET generation = 7, status = 'connected'");
  sql
    .prepare(`INSERT INTO raw_items(source_key,source_type,container,item_timestamp,modified_token,payload_json,fetched_at)
    VALUES(?,'calendar','primary',?,'original',?,?)`)
    .run(key, cached.start, JSON.stringify(cached), cached.start);
  Object.assign(settings.calendar, { enabled: true, calendar_ids: ["primary"] });
  Object.assign(settings.notifications, {
    enabled: true,
    calendar_change_alerts: true,
    meeting_reminders: true,
    meeting_minutes_before: [10],
    meeting_context_on_first: true,
    quiet_start: "",
    quiet_end: "",
  });
  const cache = { access: { token: "fixture", generation: 7 } };
  const budget = { used: 0, limit: 50 };
  const replace = () => sql.exec("UPDATE google_connection SET generation = generation + 1");
  const rows = () => sql.prepare("SELECT source_key, modified_token, payload_json FROM raw_items").all();
  const history = rows();
  const claims = () => sql.prepare("SELECT dedup_key FROM notification_log").all();
  const calls = {
    reads: 0,
    sends: 0,
    calendar: (_url: string) => Response.json(event),
    delivery: () => Response.json({ ok: true }),
  };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.startsWith("https://api.telegram.org/")) {
      calls.sends++;
      return calls.delivery();
    }
    calls.reads++;
    return calls.calendar(url);
  });
  return {
    db,
    sql,
    replace,
    rows,
    claims,
    history,
    calls,
    budget,
    verify: () => verifyCalendarEventLive(env, db, user, settings, "chat", key, cached, cache, instant, budget, 7),
    tick: () => tickNotificationsForUser(env, db, user, "chat", settings, cache, instant, false, budget),
    sync: () => syncCalendarLive(env, db, user, settings, "chat", cache, instant, budget),
  };
}

for (const code of [200, 404, 410, 503]) {
  test(`late verification (${code}) cannot validate a previous connection or replace its history`, async (t) => {
    const f = fixture(t);
    f.calls.calendar = () => {
      f.replace();
      return Response.json(event, { status: code });
    };
    assert.equal((await f.verify()).stillValid, false);
    assert.equal(f.calls.reads, 1);
    assert.deepEqual(f.rows(), f.history);
    assert.deepEqual(f.claims(), []);
    assert.equal(f.calls.sends, 0);
    await f.sync();
    assert.equal(f.calls.reads, 1);
  });
}

test("a disconnected generation cannot fall back even on a failed provider read", async (t) => {
  const f = fixture(t);
  f.calls.calendar = () => {
    f.sql.exec("UPDATE google_connection SET status = 'disconnected'");
    throw Error("fixture offline");
  };
  assert.equal((await f.verify()).stillValid, false);
  assert.equal(f.calls.reads, 1);
});

test("same-generation fallback, meeting claim, cache reuse, cancellation and dedup", async (t) => {
  const f = fixture(t);
  f.calls.calendar = () => new Response(null, { status: 503 });
  assert.equal((await f.verify()).stillValid, true);
  f.calls.calendar = () => Response.json(event);
  await f.tick();
  await f.tick();
  assert.equal(f.calls.reads, 2);
  assert.equal(f.calls.sends, 1);
  f.calls.calendar = () => new Response(null, { status: 410 });
  assert.equal((await f.verify()).stillValid, false);
  assert.equal(JSON.parse(String(f.rows()[0]?.payload_json)).status, "cancelled");
  assert.equal(f.calls.sends, 2);
  assert.equal(f.claims().length, 2);
});

test("a replacement after live verification but before meeting delivery rejects the claim", async (t) => {
  const f = fixture(t);
  const many = f.db.many;
  let context = false;
  f.db.many = async (stmts) => {
    if (stmts.some((s) => s.sql.includes("FROM tasks"))) {
      context = true;
      f.replace();
    }
    return many(stmts);
  };
  await f.tick();
  assert.equal(context, true);
  assert.equal(f.calls.sends, 0);
  assert.deepEqual(f.claims(), []);
});

test("an old meeting send failure cannot release a replacement connection's claim", async (t) => {
  const f = fixture(t);
  f.calls.delivery = () => {
    f.replace();
    f.sql.exec("UPDATE notification_log SET sent_at = 'replacement'");
    return new Response(null, { status: 503 });
  };
  await f.tick();
  assert.equal(f.calls.sends, 1);
  assert.equal(f.sql.prepare("SELECT sent_at FROM notification_log").get()?.sent_at, "replacement");
});

test("sync rejects vanished cancellations and additions in the same stale batch", async (t) => {
  const f = fixture(t);
  f.calls.calendar = (url) => {
    if (url.endsWith("/standup")) {
      f.replace();
      return new Response(null, { status: 404 });
    }
    return Response.json({ items: [{ ...event, id: "new" }] });
  };
  await f.sync();
  assert.equal(f.calls.reads, 2);
  assert.equal(f.calls.sends, 0);
  assert.deepEqual(f.claims(), []);
  assert.deepEqual(f.rows(), f.history);
});

test("pending alerts, overflow summary and final commit stop after a generation switch", async (t) => {
  const f = fixture(t);
  f.calls.calendar = () =>
    Response.json({ items: [event, ...Array.from({ length: 5 }, (_, i) => ({ ...event, id: String(i) }))] });
  f.calls.delivery = () => {
    f.replace();
    return Response.json({ ok: true });
  };
  await f.sync();
  assert.equal(f.calls.sends, 1);
  assert.equal(f.claims().length, 1);
  assert.deepEqual(f.rows(), f.history);
});

for (const limit of [12, 13]) {
  test(`summary reserves its own generation check and commit (budget ${limit})`, async (t) => {
    const f = fixture(t);
    f.budget.limit = limit;
    f.calls.calendar = () =>
      Response.json({ items: [event, ...Array.from({ length: 5 }, (_, i) => ({ ...event, id: String(i) }))] });
    await f.sync();
    assert.equal(f.calls.sends, limit === 13 ? 5 : 4);
    assert.equal(f.rows().length, 1 + f.calls.sends);
    assert.ok(f.budget.used <= limit);
  });
}

for (const kind of ["verification", "sync"]) {
  test(`${kind} guards changes at the transaction, not just at fetch`, async (t) => {
    const f = fixture(t);
    const tx = f.db.tx;
    let writes = 0;
    f.db.tx = async (...args) => {
      writes++;
      f.replace();
      return tx(...args);
    };
    f.calls.calendar = () => Response.json({ ...event, summary: "updated" });
    if (kind === "verification") assert.equal((await f.verify()).stillValid, false);
    else {
      f.calls.calendar = () => Response.json({ items: [{ ...event, summary: "updated" }] });
      await f.sync();
    }
    assert.equal(writes, 1);
    assert.deepEqual(f.rows(), f.history);
  });
}
