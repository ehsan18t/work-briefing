import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { completePlannedExpense, savePlannedExpense } from "../src/money_plan.ts";
import { handleMoneyCallback, processMoneyCronAlerts } from "../src/money_telegram.ts";
import { workspace } from "./money_fixture.ts";

async function fixture(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  let clock = "2027-01-31T18:00:00Z"; // Feb 1 in Dhaka
  t.mock.method(Date, "now", () => Date.parse(clock));
  settings.notifications.money_bill_alerts = false;
  settings.notifications.money_weekly_digest = true;
  const sent: { text: string; reply_markup: { inline_keyboard: { callback_data: string }[][] } }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.telegram.org/botfixture/sendMessage");
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, result: { message_id: 1 } });
  });
  const { planned, task_id, reminder_id } = await savePlannedExpense(db, settings, {
    title: "Service",
    amount: 100,
    due_date: "2027-01-31",
    create_task: true,
    create_reminder_at: "2040-03-05 16:30",
  });
  const id = planned.id;
  const digest = async () => {
    await processMoneyCronAlerts(
      db,
      { TELEGRAM_BOT_TOKEN: "fixture" } as Env,
      "18",
      settings,
      "morning",
      "2027-02-01",
      new Set(),
    );
    assert.equal(sent.length, 1);
    const message = sent[0];
    assert.ok(message);
    const rows = message.reply_markup.inline_keyboard.map((row) => row.map((button) => button.callback_data));
    for (const data of rows.flat()) assert.ok(Buffer.byteLength(data) <= 64);
    const [roll, drop] = rows.find((row) => row[0]?.includes(`:${id}:`)) ?? [];
    assert.ok(roll && drop);
    return { roll, drop, rows, text: message.text };
  };
  const press = (data: string) => handleMoneyCallback(db, settings, data);
  const snapshot = () =>
    ["money_planned_expenses", "money_audit_log", "tasks", "task_history", "reminders"].map((table) =>
      sql.prepare(`SELECT * FROM ${table}`).all(),
    );
  const stale = async (...buttons: string[]) => {
    const before = snapshot();
    for (const button of buttons) assert.match((await press(button)) ?? "", /expired/);
    assert.deepEqual(snapshot(), before);
  };
  return {
    db,
    sql,
    settings,
    id,
    task_id,
    reminder_id,
    digest,
    press,
    snapshot,
    stale,
    expire: () => {
      clock = "2027-02-28T18:00:00Z";
    },
  };
}

test("Month Close shows the actual backlog periods and rolls the displayed partial once", async (t) => {
  const { db, sql, settings, id, digest, press, stale } = await fixture(t);
  const older = await savePlannedExpense(db, settings, { title: "Backlog", amount: 15, target_month: "2026-10" });
  await savePlannedExpense(db, settings, { title: "Current", amount: 80, target_month: "2027-02" });
  await completePlannedExpense(db, settings, id, { amount: 25, partial: true });
  const { roll, drop, rows, text } = await digest();
  assert.equal(rows.length, 2);
  assert.match(text, /2026-10 · Backlog/);
  assert.match(text, /2027-01 · Service/);
  assert.doesNotMatch(text, /Current/);
  assert.equal(await press(roll), "Moved Service to 2027-02");
  const plan = sql.prepare("SELECT * FROM money_planned_expenses WHERE id=?").get(id);
  assert.equal(plan?.target_month, "2027-02");
  assert.equal(plan?.due_date, "2027-02-28");
  assert.equal(plan?.paid_minor, 2500);
  assert.equal(plan?.status, "partial");
  await stale(roll, drop);
  const oldRoll = rows.find((row) => row[0]?.includes(older.planned.id))?.[0];
  assert.ok(oldRoll);
  assert.equal(await press(oldRoll), "Moved Backlog to 2027-02");
  assert.equal(sql.prepare("SELECT count(*) n FROM money_audit_log WHERE action='rollover'").get()?.n, 2);
});

test("Drop cancels the displayed plan and resolves its linked records once", async (t) => {
  const { sql, id, task_id, reminder_id, digest, press, stale } = await fixture(t);
  const { roll, drop } = await digest();
  await stale(`pe:drop:${id}`, `pe:roll:${id}`, `${drop}:extra`);
  assert.equal(await press(drop), "Cancelled planned spend: Service");
  assert.equal(sql.prepare("SELECT status FROM tasks WHERE id=?").get(task_id)?.status, "cancelled");
  assert.ok(sql.prepare("SELECT done_at FROM reminders WHERE id=?").get(reminder_id)?.done_at);
  assert.equal(sql.prepare("SELECT status FROM money_planned_expenses WHERE id=?").get(id)?.status, "cancelled");
  await stale(drop, roll);
});

test("Both actions expire at the next local month even on an untouched plan", async (t) => {
  const { digest, stale, expire } = await fixture(t);
  const { roll, drop } = await digest();
  expire();
  await stale(roll, drop);
});

test("Neither action follows a plan rescheduled after the digest, even if restored", async (t) => {
  const { sql, digest, stale } = await fixture(t);
  const { roll, drop } = await digest();
  for (const month of ["2027-04", "2027-01"]) {
    sql.prepare("UPDATE money_planned_expenses SET target_month=?,revision=revision+1").run(month);
    await stale(roll, drop);
  }
});

for (const action of ["roll", "drop"] as const) {
  test(`${action} reclaims the exact occurrence in the write transaction`, async (t) => {
    const { db, sql, digest, press } = await fixture(t);
    const button = (await digest())[action];
    const tx = db.tx.bind(db);
    let changed = false;
    t.mock.method(db, "tx", (...args: Parameters<typeof tx>) => {
      if (args[1] && !changed) {
        sql.exec("UPDATE money_planned_expenses SET status='paid'");
        changed = true;
      }
      return tx(...args);
    });
    assert.match((await press(button)) ?? "", /expired/);
    assert.equal(changed, true);
    assert.equal(sql.prepare("SELECT status FROM money_planned_expenses").get()?.status, "paid");
    assert.equal(sql.prepare("SELECT done_at FROM reminders").get()?.done_at, null);
    assert.equal(
      sql.prepare("SELECT count(*) n FROM money_audit_log WHERE action IN ('rollover','cancel')").get()?.n,
      0,
    );
  });

  test(`${action} rolls back plan and linked effects if the audit cannot be saved`, async (t) => {
    const { sql, digest, press, snapshot } = await fixture(t);
    const button = (await digest())[action];
    sql.exec(
      "CREATE TRIGGER reject_audit BEFORE INSERT ON money_audit_log BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
    );
    const before = snapshot();
    await assert.rejects(press(button), /audit unavailable/);
    assert.deepEqual(snapshot(), before);
  });
}
