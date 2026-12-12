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
    reads: 0,
    provider: undefined as ((url: string) => Response | Promise<Response>) | undefined,
    send: () => Response.json({ ok: true }),
  };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.startsWith("https://api.telegram.org/")) {
      calls.messages.push(JSON.parse(String(init.body)).text);
      return calls.send();
    }
    assert.ok(url.startsWith("https://www.googleapis.com/calendar/"));
    calls.reads++;
    if (calls.provider) return calls.provider(url);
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
    verify: (budget = { used: 0, limit: 5 }, minute = 0) =>
      verifyCalendarEventLive(
        env,
        db,
        user,
        settings,
        calls.chat,
        key,
        payload(),
        cache,
        now + minute * 60_000,
        budget,
        cache.access.generation,
      ),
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
for (const shift of [0.5, -0.5]) {
  for (const moveEnd of [true, false]) {
    test(`sub-minute correction ${shift} min, moveEnd=${moveEnd}: latest display, original receipt`, async (t) => {
      const f = fixture(t);
      f.calls.send = () => new Response(null, { status: 503 });
      await f.verify();
      f.calls.next = event(40 + shift);
      if (!moveEnd) f.calls.next.end = event(40).end;
      f.calls.send = () => Response.json({ ok: true });
      await f.sync(5);
      await f.sync(10);
      assert.equal(f.calls.messages.length, 2);
      assert.match(f.calls.messages[1] ?? "", shift < 0 ? /2:51 PM/ : /2:52 PM/);
      assert.equal(
        f.sql.prepare("SELECT dedup_key FROM notification_log").get()?.dedup_key,
        `calchange:${key}:rescheduled:${Date.parse(at(10))}->${Date.parse(at(40))}`,
      );
      assert.equal(f.pending().length, 0);
    });
  }
}

for (const time of [10, 10.5, 9.5]) {
  test(`an unannounced move back to minute ${time} does not announce either direction`, async (t) => {
    const f = fixture(t);
    f.calls.send = () => new Response(null, { status: 429 });
    await f.verify();
    f.calls.next = event(time);
    f.calls.send = () => Response.json({ ok: true });
    await f.sync();
    await f.sync(10);
    assert.equal(f.calls.messages.length, 1);
    assert.equal(f.pending().length, 0);
    assert.equal(f.payload().start, at(time));
  });
}

test("two successive small edits reaching exactly one minute produce just the material replacement", async (t) => {
  const f = fixture(t);
  f.calls.send = () => new Response(null, { status: 503 });
  await f.verify();
  f.calls.next = event(40.5);
  await f.sync(5);
  assert.equal(f.pending().length, 1);
  f.calls.next = event(41);
  f.calls.send = () => Response.json({ ok: true });
  await f.sync(10);
  await f.sync(15);
  assert.equal(f.calls.messages.length, 3);
  assert.match(f.calls.messages[2] ?? "", /2:53 PM/);
  assert.equal(f.pending().length, 0);
  assert.equal(f.payload().start, at(41));
});

for (const failure of ["500", "partial", "missing end", "offsetless", "wrong direct ID"]) {
  test(`${failure}: no cached replay without renewed evidence; recover when authoritative`, async (t) => {
    const f = fixture(t);
    f.calls.send = () => new Response(null, { status: 503 });
    await f.verify();
    f.calls.send = () => Response.json({ ok: true });
    f.calls.provider = (url) => {
      if (failure === "500") return new Response(null, { status: 500 });
      if (failure === "partial")
        return url.includes("pageToken=")
          ? new Response(null, { status: 500 })
          : Response.json({ items: [event(40)], nextPageToken: "second" });
      if (failure === "wrong direct ID")
        return url.includes("/events?") ? Response.json({ items: [] }) : Response.json({ ...event(40), id: "other" });
      const next = event(40);
      return Response.json({
        items: [
          failure === "missing end"
            ? { ...next, end: undefined }
            : { ...next, start: { dateTime: at(40).slice(0, -1) } },
        ],
      });
    };
    await f.sync(5);
    assert.equal(f.calls.messages.length, 1);
    assert.equal(f.calls.reads, failure === "partial" || failure === "wrong direct ID" ? 3 : 2);
    assert.equal(f.pending().length, 1);
    assert.equal(f.payload().start, at(40));
    f.calls.provider = undefined;
    await f.sync(10);
    await f.sync(15);
    assert.equal(f.calls.messages.length, 2);
    assert.equal(f.pending().length, 0);
  });
}

for (const tombstone of [true, false]) {
  test(`omitted event (deleted=${tombstone}): bounded direct verification before retry`, async (t) => {
    const f = fixture(t);
    f.calls.next = tombstone ? { id: "plan", status: "cancelled" } : event(10000);
    f.calls.send = () => new Response(null, { status: 429 });
    await f.verify();
    f.calls.send = () => Response.json({ ok: true });
    f.calls.provider = (url) =>
      url.includes("/events?")
        ? Response.json({ items: [] })
        : tombstone
          ? new Response(null, { status: 410 })
          : Response.json(f.calls.next);
    const budget = { used: 0, limit: 6 };
    await f.sync(5, budget);
    assert.equal(f.calls.reads, 3);
    assert.equal(f.calls.messages.length, 2);
    assert.ok(budget.used <= budget.limit);
    assert.equal(f.pending().length, 0);
    await f.sync(10);
    assert.equal(f.calls.messages.length, 2);
  });
}
for (const path of ["list", "lookup", "verify"]) {
  test(`timed move landing at midnight, superseded by all-day via ${path}: no timed replay`, async (t) => {
    const f = fixture(t);
    f.calls.next = event(948);
    f.calls.send = () => new Response(null, { status: 503 });
    await f.verify();
    assert.equal(f.pending().length, 1);
    f.calls.next = { id: "plan", summary: "All day", start: { date: "2026-12-02" }, end: { date: "2026-12-03" } };
    f.calls.send = () => Response.json({ ok: true });
    if (path === "lookup")
      f.calls.provider = (url) => Response.json(url.includes("/events?") ? { items: [] } : f.calls.next);
    if (path === "verify") await f.verify(undefined, 1);
    else await f.sync();
    assert.equal(f.payload().start, "2026-12-02");
    assert.equal(f.pending().length, 0);
    assert.equal(f.calls.messages.length, 1);
  });
}

for (const target of [10, 9.5, 10.5]) {
  test(`verified reversal to ${target} cancels only the unresolved move and uses one atomic write`, async (t) => {
    const f = fixture(t);
    f.calls.next = event(target === 10.5 ? 12 : 11);
    f.calls.send = () => new Response(null, { status: 503 });
    await f.verify();
    assert.equal(f.pending().length, 1);
    f.calls.next = event(target);
    f.calls.send = () => Response.json({ ok: true });
    const budget = { used: 0, limit: 5 };
    await f.verify(budget, 1);
    assert.equal(budget.used, 2);
    assert.equal(f.calls.reads, 2);
    assert.equal(f.payload().start, at(target));
    assert.equal(f.pending().length, 0);
    await f.sync();
    assert.equal(f.calls.messages.length, 1);
    assert.equal(f.receipt(), undefined);
  });
}

for (const prior of [
  "success",
  "uncertain",
  "inflight",
  "expired",
  "generation",
  "recipient",
  "material",
  "cancellation",
]) {
  test(`verified correction not suppressed after ${prior}`, async (t) => {
    const f = fixture(t);
    f.calls.next = event(12);
    f.calls.send = () => {
      if (prior === "uncertain") throw Error("timeout");
      return prior === "success" ? Response.json({ ok: true }) : new Response(null, { status: 503 });
    };
    if (prior === "inflight")
      f.db.run = async () => {
        throw Error("leave lease pending");
      };
    await f.verify();
    if (prior === "expired")
      f.sql
        .prepare("UPDATE meta SET value=json_set(value,'$.expires',?) WHERE key GLOB 'calendar-change:v1:*'")
        .run(now + 60_000);
    if (prior === "generation") {
      f.cache.access.generation = 8;
      f.sql.exec("UPDATE google_connection SET generation=8");
    }
    if (prior === "recipient") f.calls.chat = "other";
    f.calls.send = () => Response.json({ ok: true });
    f.calls.next =
      prior === "cancellation" ? { id: "plan", status: "cancelled" } : event(prior === "material" ? 11 : 10);
    const budget = { used: 0, limit: 5 };
    await f.verify(budget, 1);
    assert.equal(budget.used, 5);
    assert.equal(f.calls.messages.length, 2);
    assert.equal(f.pending().length, 0);
  });
}

test("a newer intent blocks stale verification even when the cache still matches", async (t) => {
  const f = fixture(t);
  f.calls.next = event(11);
  f.calls.send = () => new Response(null, { status: 503 });
  await f.verify();
  f.sql
    .prepare("UPDATE meta SET value=json_set(value,'$.created',?) WHERE key GLOB 'calendar-change:v1:*'")
    .run(now + 120_000);
  const newer = f.pending();
  f.calls.next = event(10);
  assert.equal((await f.verify(undefined, 1)).stillValid, false);
  assert.deepEqual(f.pending(), newer);
  assert.equal(f.payload().start, at(11));
  assert.equal(f.calls.messages.length, 1);
});

test("a rollback while retiring an unresolved reversal leaves both original intent and cached move", async (t) => {
  const f = fixture(t);
  f.calls.next = event(11);
  f.calls.send = () => new Response(null, { status: 503 });
  await f.verify();
  const before = f.pending();
  f.sql.exec(
    "CREATE TRIGGER reject_reversal BEFORE DELETE ON meta WHEN OLD.key GLOB 'calendar-change:v1:*' BEGIN SELECT RAISE(ABORT,'rollback'); END",
  );
  f.calls.next = event(10);
  await f.verify(undefined, 1);
  assert.deepEqual(f.pending(), before);
  assert.equal(f.payload().start, at(11));
  assert.equal(f.calls.messages.length, 1);
});
test("a concurrent successful retry prevents a stale silent reversal without blocking unrelated updates", async (t) => {
  const f = fixture(t);
  f.calls.next = event(15);
  f.calls.send = () => new Response(null, { status: 429 });
  await f.verify();
  f.calls.send = () => Response.json({ ok: true });
  let outer = true;
  f.calls.provider = async () => {
    if (!outer) return Response.json({ items: [event(15)] });
    outer = false;
    await f.sync(1);
    assert.equal(f.pending().length, 0);
    return Response.json({ items: [event(10), { ...event(1800), id: "unrelated" }] });
  };
  const budget = { used: 0, limit: 6 };
  await f.sync(2, budget);
  assert.equal(budget.used, 3);
  assert.equal(f.calls.messages.length, 2);
  assert.equal(f.payload().start, at(15));
  assert.ok(f.sql.prepare("SELECT 1 FROM raw_items WHERE source_key='calendar:primary:unrelated'").get());
  f.calls.provider = () => Response.json({ items: [event(10), { ...event(1800), id: "unrelated" }] });
  await f.sync(3);
  await f.sync(4);
  assert.equal(f.calls.messages.length, 3);
  assert.match(f.calls.messages[2] ?? "", /2:22 PM/);
  assert.equal(f.payload().start, at(10));
});

for (const mutation of ["marker", "cache", "lease", "rollback", "none"]) {
  test(`silent periodic reversal checks claim, intent and cached state atomically: ${mutation}`, async (t) => {
    const f = fixture(t);
    f.calls.next = event(15);
    f.calls.send = () => new Response(null, { status: 429 });
    await f.verify();
    f.calls.provider = () => {
      if (mutation === "marker")
        f.sql.exec("UPDATE meta SET value=json_set(value,'$.nonce','new') WHERE key GLOB 'calendar-change:v1:*'");
      if (mutation === "cache") f.sql.exec("UPDATE raw_items SET payload_json=json_set(payload_json,'$.title','new')");
      if (mutation === "lease")
        f.sql
          .prepare("INSERT INTO notification_log(dedup_key,sent_at) VALUES(?,?)")
          .run(`calchange:${key}:rescheduled:${Date.parse(at(10))}->${Date.parse(at(15))}`, `${at(1)}|pending:lease`);
      if (mutation === "rollback")
        f.sql.exec(
          "CREATE TRIGGER reject_retirement BEFORE DELETE ON meta WHEN OLD.key GLOB 'calendar-change:v1:*' BEGIN SELECT RAISE(ABORT,'rollback'); END",
        );
      return Response.json({ items: [event(10)] });
    };
    const budget = { used: 0, limit: 6 };
    if (mutation === "rollback") await assert.rejects(f.sync(2, budget), /rollback/);
    else await f.sync(2, budget);
    assert.equal(budget.used, 3);
    assert.equal(f.calls.messages.length, 1);
    assert.equal(f.payload().start, at(mutation === "none" ? 10 : 15));
    assert.equal(f.pending().length, mutation === "none" ? 0 : 1);
    if (mutation === "marker") assert.match(String(f.pending()[0]?.value), /"nonce":"new"/);
    if (mutation === "cache") assert.equal(f.payload().title, "new");
  });
}
