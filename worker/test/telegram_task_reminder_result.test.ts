import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Db, type Stmt } from "../src/db.ts";
import worker from "../src/index.ts";
import { completeReminder } from "../src/reminders.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

const task = { action: "add_task", title: "Submit A & B" };
const when = "2041-03-12 09:00";

async function fixture(t: TestContext) {
  const { db, sql } = workspace();
  await moneyWorker(t, db, sql);
  sql.exec("INSERT INTO telegram_links(chat_id,user_id,telegram_user_id,linked_at) VALUES('18','owner','18','now')");
  const env = {
    CONTROL_DB_URL: "https://control.invalid",
    TURSO_GROUP_TOKEN: "fixture",
    TELEGRAM_BOT_TOKEN: "fixture",
    TELEGRAM_WEBHOOK_SECRET: "fixture",
    GEMINI_API_KEY: "fixture",
  } as Env;
  const sent: { text: string; reply_markup?: { inline_keyboard: { callback_data: string }[][] } }[] = [];
  let intent: object;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (new URL(url).hostname === "generativelanguage.googleapis.com") {
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(intent) }] } }] });
    }
    assert.equal(url, "https://api.telegram.org/botfixture/sendMessage");
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, result: { message_id: sent.length } });
  });

  async function receive(result: object, id = 1, text = "/ai Submit A & B") {
    intent = result;
    const pending: Promise<unknown>[] = [];
    const res = await worker.fetch(
      new Request("https://app.invalid/api/telegram/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "fixture", "Content-Type": "application/json" },
        body: JSON.stringify({
          update_id: id,
          message: {
            date: Math.floor(Date.now() / 1000),
            message_id: id,
            chat: { id: 18, type: "private" },
            from: { id: 18 },
            text,
          },
        }),
      }),
      env,
      { waitUntil: (p: Promise<unknown>) => pending.push(p) } as ExecutionContext,
    );
    await Promise.all(pending);
    assert.equal(res.status, 200);
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM tasks").get()?.n, 1);
    assert.match(sent[0]?.text ?? "", /^Added <b>Submit A &amp; B<\/b> <code>T-001<\/code>/);
    assert.equal(sent[0]?.reply_markup?.inline_keyboard[0]?.[0]?.callback_data, "task:done:T-001");
    return sent.at(-1)?.text ?? "";
  }
  const links = () =>
    sql
      .prepare("SELECT task_id FROM reminders")
      .all()
      .map((r) => r.task_id);
  return { db, sql, receive, sent, links };
}

test("plain tasks have no reminder notice", async (t) => {
  const { receive, links } = await fixture(t);
  assert.doesNotMatch(await receive(task), /remind/i);
  assert.deepEqual(links(), []);
});

test("valid task reminder keeps its linked confirmation", async (t) => {
  const { receive, links } = await fixture(t);
  assert.match(await receive({ ...task, remind_at: when }), /Reminder set for .*R-001/);
  assert.deepEqual(links(), ["T-001"]);
});

test("malformed reminder values are not echoed or silently discarded", async (t) => {
  const { receive, links } = await fixture(t);
  const reply = await receive({ ...task, remind_at: { private: "do not echo" } });
  assert.match(reply, /Reminder not set: invalid time/);
  assert.doesNotMatch(reply, /do not echo/);
  assert.deepEqual(links(), []);
});

test("invalid time keeps the task and permits a reminder-only follow-up", async (t) => {
  const { receive, links } = await fixture(t);
  const reply = await receive({ ...task, remind_at: "2041-02-30 09:00" });
  assert.match(reply, /Reminder not set: invalid time.*\/ai remind me about T-001/);
  assert.deepEqual(links(), []);
  const retry = await receive(
    { action: "add_reminder", title: task.title, target_id: "T-001", remind_at: when },
    2,
    `/ai remind me about T-001 at ${when}`,
  );
  assert.match(retry, /Reminder set:/);
  assert.deepEqual(links(), ["T-001"]);
});

for (const committed of [false, true]) {
  test(`reminder failure (committed=${committed}) reports uncertainty and avoids replay`, async (t) => {
    const { db, receive, sent, links } = await fixture(t);
    let attempts = 0;
    t.mock.method(Db.prototype, "tx", async (stmts: readonly Stmt[], guard?: Stmt) => {
      if (!stmts.some((s) => s.sql.includes("INSERT INTO reminders "))) return db.tx(stmts, guard);
      attempts++;
      if (committed) await db.tx(stmts, guard);
      throw new Error("private storage details");
    });
    const intent = { ...task, remind_at: when };
    const reply = await receive(intent);
    assert.match(reply, /Reminder unconfirmed.*\/reminders.*\/ai remind me about T-001/);
    assert.doesNotMatch(reply, /private storage|Reminder (not )?set|invalid time/);
    await receive(intent);
    assert.equal(sent.length, 1);
    assert.equal(attempts, 1);
    assert.deepEqual(links(), committed ? ["T-001"] : []);
  });
}

test("Telegram task creation retains the requested wall time even when the first occurrence is in a gap", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-03-08T07:30:00Z"));
  const { receive, db, sql } = await fixture(t);
  sql.exec("UPDATE settings SET data_json=json_set(data_json, '$.user.timezone', 'America/New_York')");
  assert.match(
    await receive({ ...task, remind_at: "2026-03-08 02:30", repeat_rule: "daily" }),
    /Reminder set for .*R-001/,
  );
  const { reminder } = await completeReminder(db, "R-001", "America/New_York");
  assert.equal(reminder.remind_at, "2026-03-09T06:30:00.000Z");
});
