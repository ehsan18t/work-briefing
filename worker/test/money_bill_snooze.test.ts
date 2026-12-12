import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Stmt } from "../src/db.ts";
import { getMoneySummary } from "../src/money_guard.ts";
import { listBills, payBill, saveBill, snoozeBill } from "../src/money_plan.ts";
import { formatBillsHtml, handleMoneyCallback, processMoneyCronAlerts } from "../src/money_telegram.ts";
import { workspace } from "./money_fixture.ts";

function fixture(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  settings.notifications.money_bill_alerts = true;
  settings.notifications.money_weekly_digest = false;
  let time = "2026-02-01T18:00:00Z"; // Feb 2 in Dhaka
  t.mock.method(Date, "now", () => Date.parse(time));
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.telegram.org/botfixture/sendMessage");
    sent.push(JSON.parse(String(init.body)).text);
    return Response.json({ ok: true, result: { message_id: sent.length } });
  });
  const morning = (day: string) =>
    processMoneyCronAlerts(db, { TELEGRAM_BOT_TOKEN: "fixture" } as Env, "18", settings, "morning", day, new Set());
  const create = (next_due_date: string, cycle = "monthly", status = "active") =>
    saveBill(db, settings, { name: "Water", amount: 500, next_due_date, cycle, status, soft_days_before: 2 });
  const markers = () => sql.prepare("SELECT * FROM money_meta WHERE key LIKE 'bill-snooze:%'").all();
  const audits = () => sql.prepare("SELECT * FROM money_audit_log WHERE action = 'snooze'").all();
  return {
    db,
    sql,
    settings,
    sent,
    morning,
    create,
    markers,
    audits,
    at: (iso: string) => {
      time = iso;
    },
  };
}

test("overdue trial stays overdue and payable at month end; only the digest waits until local midnight", async (t) => {
  const { db, settings, create, sent, morning, at, markers, audits } = fixture(t);
  const bill = await create("2026-01-31", "monthly", "trial");
  const callback = () => handleMoneyCallback(db, settings, `bill:snooze:${bill.id}:2026-01-31`);
  const before = await getMoneySummary(db, settings);
  assert.match((await callback()) ?? "", /2026-02-04/);
  assert.equal(await callback(), "Already handled");
  assert.equal(markers().length, 1);
  assert.equal(audits().length, 1);
  const after = await getMoneySummary(db, settings);
  assert.deepEqual(after.guardrails, before.guardrails);
  const current = after.upcoming_bills[0];
  assert.equal(current?.urgency, "overdue");
  assert.equal(current?.next_due_date, bill.next_due_date);
  assert.equal(current?.next_soft_due_date, bill.next_soft_due_date);
  assert.match((await formatBillsHtml(db, settings)).html, /OVERDUE.*Water.*\n.*Hard: 2026-01-31/);
  await morning("2026-02-02");
  at("2026-02-03T17:59:59Z");
  await morning("2026-02-03");
  assert.equal(sent.length, 0);
  at("2026-02-03T18:00:00Z");
  await morning("2026-02-04");
  assert.match(sent[0] ?? "", /OVERDUE.*Water.*2026-01-31/);
  const paid = await payBill(db, settings, bill.id, { expected_due_date: bill.next_due_date });
  assert.equal(paid.bill.next_due_date, "2026-02-28");
  assert.equal(await callback(), "Already handled");
  assert.equal(audits().length, 1);
});

test("due today, repeated snoozes, same-date edits and weekly skips retain the contractual weekday", async (t) => {
  const { db, settings, create, markers, morning, sent } = fixture(t);
  const bill = await create("2026-02-02", "weekly");
  const result = await snoozeBill(db, settings, bill.id, 30);
  assert.equal(result.bill.urgency, "hard_due");
  assert.equal(result.bill.next_soft_due_date, bill.next_soft_due_date);
  await snoozeBill(db, settings, bill.id, 10);
  assert.equal(markers().length, 1);
  await morning("2026-02-02");
  assert.equal(sent.length, 0);
  await saveBill(db, settings, { id: bill.id, notes: "new revision" });
  await morning("2026-02-02");
  assert.match(sent[0] ?? "", /HARD DEADLINE TODAY.*Water/);
  await snoozeBill(db, settings, bill.id, 30);
  const skipped = await payBill(db, settings, bill.id, { skip: true });
  assert.equal(skipped.bill.next_due_date, "2026-02-09");
  assert.equal((await listBills(db, settings, { digestOnly: true })).length, 1);
});

test("pre-hard reminders still move from the soft date and clamp, while cancelled bills do not snooze", async (t) => {
  const { db, settings, create, markers, audits } = fixture(t);
  const bill = await create("2026-02-08");
  assert.equal((await snoozeBill(db, settings, bill.id, 1)).bill.next_soft_due_date, "2026-02-07");
  assert.equal((await snoozeBill(db, settings, bill.id, 3)).bill.next_soft_due_date, "2026-02-08");
  const cancelled = await create("2026-02-01", "weekly", "cancelled");
  await assert.rejects(snoozeBill(db, settings, cancelled.id), /cancelled/);
  assert.equal(audits().length, 2);
  assert.equal(markers().length, 0);
});

test("paused bills accept soft, due and overdue snoozes without activating or sending alerts", async (t) => {
  const { db, settings, create, morning, sent, at } = fixture(t);
  for (const due of ["2026-02-05", "2026-02-02", "2026-02-01"]) {
    const original = await create(due, "weekly", "paused");
    const { bill } = await snoozeBill(db, settings, original.id, 2);
    assert.equal(bill.status, "paused");
    assert.equal(bill.urgency, "ok");
    assert.equal(bill.next_due_date, due);
    assert.equal(bill.next_soft_due_date, due === "2026-02-05" ? due : original.next_soft_due_date);
  }
  await morning("2026-02-02");
  at("2026-02-05T04:00:00Z");
  await morning("2026-02-05");
  assert.equal(sent.length, 0);
});

for (const skip of [false, true]) {
  test(`concurrent ${skip ? "skip" : "payment"} beats an old overdue weekly snooze without muting the next bill`, async (t) => {
    const { db, settings, create, markers, audits, morning, sent } = fixture(t);
    const bill = await create("2026-01-19", "weekly");
    const tx = db.tx.bind(db);
    t.mock.method(
      db,
      "tx",
      async (stmts: readonly Stmt[], guard?: Stmt) => {
        await payBill(db, settings, bill.id, { skip });
        return tx(stmts, guard);
      },
      { times: 1 },
    );
    const result = await snoozeBill(db, settings, bill.id, 2, "telegram", bill.next_due_date);
    assert.equal(result.already_handled, true);
    assert.equal(result.bill.next_due_date, "2026-01-26");
    assert.equal(markers().length, 0);
    assert.equal(audits().length, 0);
    await morning("2026-02-02");
    assert.match(sent[0] ?? "", /OVERDUE.*2026-01-26/);
  });
}

test("a failed alert marker write rolls back the revision and audit", async (t) => {
  const { db, sql, settings, create, markers, audits } = fixture(t);
  const bill = await create("2026-01-31");
  sql.exec("CREATE TRIGGER fail_marker BEFORE INSERT ON money_meta BEGIN SELECT RAISE(ABORT, 'marker failed'); END");
  await assert.rejects(snoozeBill(db, settings, bill.id), /marker failed/);
  assert.deepEqual(await listBills(db, settings), [bill]);
  assert.equal(audits().length, 0);
  assert.equal(markers().length, 0);
});

test("snoozing one overdue weekly bill leaves other alerts and its next backlogged occurrence visible", async (t) => {
  const { db, settings, create, morning, sent, at } = fixture(t);
  const bill = await saveBill(db, settings, { name: "Milk", amount: 10, cycle: "weekly", next_due_date: "2026-01-19" });
  await create("2026-02-02");
  const { bill: deferred } = await snoozeBill(db, settings, bill.id, 10);
  assert.equal(deferred.next_soft_due_date, null);
  assert.equal(deferred.next_due_date, "2026-01-19");
  await morning("2026-02-02");
  assert.match(sent[0] ?? "", /HARD DEADLINE TODAY.*Water/);
  assert.doesNotMatch(sent[0] ?? "", /Milk/);
  const { bill: paid } = await payBill(db, settings, bill.id, { expected_due_date: bill.next_due_date });
  assert.equal(paid.next_due_date, "2026-01-26");
  at("2026-02-02T18:00:00Z");
  await morning("2026-02-03");
  assert.match(sent[1] ?? "", /OVERDUE.*Milk.*2026-01-26/);
});
