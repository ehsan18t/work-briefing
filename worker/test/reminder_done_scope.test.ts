import assert from "node:assert/strict";
import { test } from "node:test";
import { Db } from "../src/db.ts";
import worker from "../src/index.ts";
import { migrations } from "../src/migrations.gen.ts";
import { addReminder, getReminder } from "../src/reminders.ts";
import { addTask } from "../src/tasks.ts";
import { workspace } from "./money_fixture.ts";

for (const repeat of ["", "daily"]) {
  test(`Telegram Done acknowledges only the ${repeat || "one-time"} reminder, not its linked task`, async (t) => {
    const due = "2026-12-10T01:00:00.000Z";
    t.mock.method(Date, "now", () => Date.parse(due) + 60_000);
    const { db, sql } = workspace();
    for (const m of migrations.control) for (const statement of m.statements) sql.exec(statement);
    sql.exec(`INSERT INTO users(id,email,name,db_name,db_url,created_at)
      VALUES('owner','owner@example.invalid','Fixture','local','https://workspace.invalid','now');
      INSERT INTO telegram_links(chat_id,user_id,telegram_user_id,linked_at) VALUES('18','owner','18','now')`);
    t.mock.method(Db.prototype, "many", db.many);
    t.mock.method(Db.prototype, "tx", db.tx);
    const env = {
      CONTROL_DB_URL: "https://control.invalid",
      TURSO_GROUP_TOKEN: "fixture",
      TELEGRAM_BOT_TOKEN: "fixture",
      TELEGRAM_WEBHOOK_SECRET: "fixture",
    } as Env;
    let answer = "";
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/answerCallbackQuery")) answer = JSON.parse(String(init.body)).text;
      return Response.json({ ok: true });
    });
    async function tap(data: string, update: number) {
      answer = "";
      const req = new Request("https://app.invalid/api/telegram/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "fixture", "Content-Type": "application/json" },
        body: JSON.stringify({
          update_id: update,
          callback_query: {
            id: String(update),
            data,
            from: { id: 18 },
            message: { message_id: 7, chat: { id: 18, type: "private" } },
          },
        }),
      });
      assert.equal((await worker.fetch(req, env, {} as ExecutionContext)).status, 200);
      return answer;
    }

    const task = await addTask(db, { title: "Submit report", due_date: "2026-12-10", repeat_rule: repeat }, "bot");
    const { id } = await addReminder(db, "UTC", {
      title: "Check progress",
      task_id: task.id,
      remind_at: due,
      repeat_rule: repeat,
    });
    const snapshot = () => ({
      task: sql.prepare("SELECT * FROM tasks WHERE id = ?").get(task.id),
      history: sql.prepare("SELECT * FROM task_history WHERE task_id = ? ORDER BY id").all(task.id),
    });
    const before = snapshot();
    const done = `rem:done:${id}:${Date.parse(due)}`;
    assert.match(await tap(done, 1), repeat ? /^Done! Next:/ : /^Marked done$/);
    const handled = await getReminder(db, id);
    if (repeat) {
      assert.equal(handled.remind_at, "2026-12-11T01:00:00.000Z");
      assert.equal(handled.done_at, null);
    } else {
      assert.ok(handled.done_at);
    }
    assert.deepEqual(snapshot(), before);
    assert.equal(await tap(done, 1), "Already handled");
    assert.equal(await tap(done, 2), "Already handled");
    assert.deepEqual(await getReminder(db, id), handled);
    assert.deepEqual(snapshot(), before);

    assert.equal(await tap(`task:done:${task.id}`, 3), `${task.id} marked done`);
    const after = snapshot();
    assert.equal(after.history.length, before.history.length + 1);
    if (repeat) assert.equal(after.task?.due_date, "2026-12-11");
    else assert.equal(after.task?.status, "completed");
  });
}
