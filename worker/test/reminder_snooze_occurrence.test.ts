import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Db } from "../src/db.ts";
import worker from "../src/index.ts";
import { migrations } from "../src/migrations.gen.ts";
import { addReminder, getReminder, snoozeReminder } from "../src/reminders.ts";
import { workspace } from "./money_fixture.ts";

const due = "2026-12-10T01:00:00.000Z";
const tickAt = "2026-12-10T01:01:00.000Z";

async function fixture(t: TestContext, repeat = "") {
  let clock = Date.parse(tickAt);
  t.mock.method(Date, "now", () => clock);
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
    TELEGRAM_WEBHOOK_SECRET: "fixture",
  } as Env;
  t.mock.method(Db.prototype, "many", db.many);
  t.mock.method(Db.prototype, "tx", db.tx);
  const answers = new Map<string, string>();
  const buttons = new Map<string, string>();
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.ok(url.startsWith("https://api.telegram.org/botfixture/"));
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/answerCallbackQuery")) answers.set(body.callback_query_id, body.text);
    if (url.endsWith("/sendMessage")) {
      for (const button of body.reply_markup?.inline_keyboard[0] ?? []) {
        assert.ok(Buffer.byteLength(button.callback_data) <= 64);
        buttons.set(button.text, button.callback_data);
      }
    }
    return Response.json({ ok: true });
  });
  const { id } = await addReminder(db, "UTC", { title: "Check in", remind_at: due, repeat_rule: repeat });
  async function tick(iso: string) {
    clock = Date.parse(iso);
    buttons.clear();
    const work: Promise<unknown>[] = [];
    await worker.scheduled({ scheduledTime: Date.parse(iso) } as ScheduledController, env, {
      waitUntil: (p: Promise<unknown>) => work.push(p),
    } as unknown as ExecutionContext);
    await Promise.all(work);
    assert.deepEqual([...buttons.keys()], ["Done", "+15m", "+1h", "Tomorrow 9am"]);
    return new Map(buttons);
  }
  let update = 0;
  async function tap(data: string | undefined) {
    assert.ok(data);
    const cb = String(++update);
    const req = new Request("https://app.invalid/api/telegram/webhook", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "fixture", "Content-Type": "application/json" },
      body: JSON.stringify({
        update_id: update,
        callback_query: {
          id: cb,
          data,
          from: { id: 18 },
          message: { message_id: 7, chat: { id: 18, type: "private" } },
        },
      }),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    assert.equal(res.status, 200);
    return answers.get(cb);
  }
  return { db, id, tick, tap, initial: await tick(tickAt), read: () => getReminder(db, id) };
}

for (const [label, next] of [
  ["+15m", "2026-12-10T01:16:00.000Z"],
  ["+1h", "2026-12-10T02:01:00.000Z"],
  ["Tomorrow 9am", "2026-12-11T03:00:00.000Z"],
] as const) {
  test(`Telegram ${label} consumes an alert once, even for distinct update IDs`, async (t) => {
    const { initial, tap, read } = await fixture(t);
    const results = await Promise.all([tap(initial.get(label)), tap(initial.get(label))]);
    assert.equal(results.filter((r) => r === "Already handled").length, 1);
    const moved = await read();
    assert.equal(moved.remind_at, next);
    assert.equal(moved.sent_at, null);
    assert.equal(await tap(initial.get("+1h")), "Already handled");
    assert.deepEqual(await read(), moved);
  });
}

test("legacy snoozes are inert and Done cannot be undone by an old alert", async (t) => {
  const { initial, tap, read, id } = await fixture(t);
  const before = await read();
  for (const data of [`rem:snooze:${id}:15`, `rem:tomorrow:${id}`]) {
    assert.match((await tap(data)) ?? "", /Outdated/);
    assert.deepEqual(await read(), before);
  }
  assert.equal(await tap(initial.get("Done")), "Marked done");
  const done = await read();
  assert.ok(done.done_at);
  assert.equal(await tap(initial.get("+15m")), "Already handled");
  assert.equal(await tap(initial.get("Tomorrow 9am")), "Already handled");
  assert.deepEqual(await read(), done);
});

test("a new delivery at the same due time replaces the original buttons", async (t) => {
  const { initial, tap, read, db, id, tick } = await fixture(t);
  await snoozeReminder(db, id, "UTC", { remind_at: due });
  const current = await tick("2026-12-10T01:02:00.000Z");
  const before = await read();
  assert.equal(await tap(initial.get("+1h")), "Already handled");
  assert.deepEqual(await read(), before);
  assert.match((await tap(current.get("+1h"))) ?? "", /Snoozed/);
});

test("a previous daily reminder cannot move the next claimed occurrence", async (t) => {
  const { initial, tap, read, tick } = await fixture(t, "daily");
  const current = await tick("2026-12-11T01:01:00.000Z");
  const advanced = await read();
  assert.equal(advanced.remind_at, "2026-12-11T01:00:00.000Z");
  assert.equal(await tap(initial.get("Tomorrow 9am")), "Already handled");
  assert.deepEqual(await read(), advanced);
  assert.match((await tap(current.get("Tomorrow 9am"))) ?? "", /Moved/);
  assert.equal((await read()).remind_at, "2026-12-12T03:00:00.000Z");
});
