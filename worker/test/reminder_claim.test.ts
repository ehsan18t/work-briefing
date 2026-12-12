import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Db, type Stmt } from "../src/db.ts";
import worker from "../src/index.ts";
import { migrations } from "../src/migrations.gen.ts";
import { addReminder, completeReminder, getReminder, snoozeReminder } from "../src/reminders.ts";
import { workspace } from "./money_fixture.ts";

const tickAt = "2026-12-10T01:01:00.000Z";
const due = "2026-12-10T01:00:00.000Z";
const later = "2026-12-10T02:01:00.000Z";

function scheduler(t: TestContext) {
  t.mock.method(Date, "now", () => Date.parse(tickAt));
  const { db, sql, settings } = workspace();
  for (const m of migrations.control) for (const statement of m.statements) sql.exec(statement);
  sql.exec(`INSERT INTO users(id,email,name,db_name,db_url,created_at)
    VALUES('owner','owner@example.invalid','Fixture','local','https://workspace.invalid','now');
    INSERT INTO telegram_links(chat_id,user_id,telegram_user_id,linked_at) VALUES('18','owner','18','now')`);
  settings.notifications.enabled = true;
  sql.prepare("UPDATE settings SET data_json = ?").run(JSON.stringify(settings));
  const env = {
    CONTROL_DB_URL: "https://control.invalid",
    TURSO_GROUP_TOKEN: "fixture",
    TELEGRAM_BOT_TOKEN: "fixture",
  } as Env;
  const sent: string[] = [];
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => errors.push(args));
  let afterRead: (() => Promise<void>) | undefined;
  let delivery: (() => Promise<Response>) | undefined;
  t.mock.method(Db.prototype, "many", async (stmts: readonly Stmt[]) => {
    const rows = await db.many(stmts);
    if (stmts[0]?.sql.includes("SELECT * FROM reminders") && afterRead) {
      const action = afterRead;
      afterRead = undefined;
      await action();
    }
    return rows;
  });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.telegram.org/botfixture/sendMessage");
    sent.push(String(init.body));
    if (delivery) {
      const action = delivery;
      delivery = undefined;
      return action();
    }
    return Response.json({ ok: true });
  });
  const tick = async (iso = tickAt) => {
    const work: Promise<unknown>[] = [];
    await worker.scheduled({ scheduledTime: Date.parse(iso) } as ScheduledController, env, {
      waitUntil: (p: Promise<unknown>) => work.push(p),
    } as unknown as ExecutionContext);
    await Promise.all(work);
  };
  return {
    db,
    sql,
    sent,
    errors,
    tick,
    afterRead(action: () => Promise<void>) {
      afterRead = action;
    },
    onDelivery(action: () => Promise<Response>) {
      delivery = action;
    },
  };
}

test("a fresh snooze or completion supersedes the scheduler's due snapshot", async (t) => {
  const f = scheduler(t);
  const first = await addReminder(f.db, "UTC", { title: "Later", remind_at: due });
  const second = await addReminder(f.db, "UTC", { title: "Done", remind_at: due });
  const third = await addReminder(f.db, "UTC", { title: "Repeat", remind_at: due, repeat_rule: "daily" });
  f.afterRead(async () => {
    await snoozeReminder(f.db, first.id, "UTC", { remind_at: later });
    await completeReminder(f.db, second.id, "UTC");
    await completeReminder(f.db, third.id, "UTC");
  });
  await f.tick();
  assert.deepEqual(f.sent, []);
  assert.equal((await getReminder(f.db, first.id)).remind_at, later);
  assert.ok((await getReminder(f.db, second.id)).done_at);
  assert.equal((await getReminder(f.db, third.id)).remind_at, "2026-12-11T01:00:00.000Z");
  for (const r of [first, second, third]) assert.equal((await getReminder(f.db, r.id)).sent_at, null);
  await f.tick(later);
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0]?.includes("Later"));
  assert.deepEqual(f.errors, []);
});

test("concurrent ticks dispatch one alert, using the claimed row rather than the initial read", async (t) => {
  const f = scheduler(t);
  const r = await addReminder(f.db, "UTC", { title: "Original", remind_at: due });
  f.afterRead(async () => {
    f.sql.prepare("UPDATE reminders SET title = 'Current', notes = 'New note' WHERE id = ?").run(r.id);
  });
  await Promise.all([f.tick(), f.tick()]);
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0]?.includes("Current") && f.sent[0].includes("New note"));
  assert.ok(f.sent[0]?.includes(`rem:done:${r.id}:${Date.parse(due)}`));
  assert.equal((await getReminder(f.db, r.id)).sent_at, tickAt);
  assert.deepEqual(f.errors, []);
});

test("a failed delivery releases only its own occurrence for retry", async (t) => {
  const f = scheduler(t);
  const r = await addReminder(f.db, "UTC", { title: "Retry", remind_at: due });
  f.onDelivery(async () => Response.json({ ok: false, description: "temporary" }, { status: 503 }));
  await f.tick();
  assert.equal((await getReminder(f.db, r.id)).sent_at, null);
  await f.tick();
  await f.tick();
  assert.equal(f.sent.length, 2);
  assert.equal((await getReminder(f.db, r.id)).sent_at, tickAt);
  assert.deepEqual(f.errors, [["reminder send failed", { disposition: "retry", status: 503 }]]);
});

test("an older failed send cannot release a rescheduled occurrence claimed in the same tick", async (t) => {
  const f = scheduler(t);
  const r = await addReminder(f.db, "UTC", { title: "New occurrence", remind_at: due });
  f.onDelivery(async () => {
    await snoozeReminder(f.db, r.id, "UTC", { remind_at: tickAt });
    await f.tick();
    return Response.json({ ok: false, description: "temporary" }, { status: 503 });
  });
  await f.tick();
  await f.tick();
  assert.equal(f.sent.length, 2);
  assert.equal((await getReminder(f.db, r.id)).sent_at, tickAt);
  assert.equal((await getReminder(f.db, r.id)).remind_at, tickAt);
  assert.deepEqual(f.errors, [["reminder send failed", { disposition: "superseded", status: 503 }]]);
});

test("only a still-sent recurring occurrence advances on the next cycle", async (t) => {
  const f = scheduler(t);
  const yesterday = "2026-12-09T01:00:00.000Z";
  const r = await addReminder(f.db, "UTC", { title: "Reopened", remind_at: yesterday, repeat_rule: "daily" });
  const normal = await addReminder(f.db, "UTC", { title: "Normal", remind_at: yesterday, repeat_rule: "daily" });
  f.sql.prepare("UPDATE reminders SET sent_at = ?").run(yesterday);
  f.afterRead(async () => {
    await snoozeReminder(f.db, r.id, "UTC", { remind_at: yesterday });
  });
  await f.tick();
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0]?.includes("Normal"));
  assert.equal((await getReminder(f.db, normal.id)).remind_at, due);
  assert.equal((await getReminder(f.db, r.id)).sent_at, null);
  assert.equal((await getReminder(f.db, r.id)).remind_at, yesterday);
  assert.deepEqual(f.errors, []);
});
