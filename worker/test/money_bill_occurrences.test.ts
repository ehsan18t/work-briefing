import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { MoneyForecastMonth } from "../../shared/types.ts";
import { saveAccount } from "../src/money.ts";
import { getCashflowForecast, getMoneySummary } from "../src/money_guard.ts";
import { saveBill, snoozeBill } from "../src/money_plan.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

function fixture(t: TestContext) {
  const ws = workspace();
  t.after(() => ws.sql.close());
  t.mock.method(Date, "now", () => Date.parse("2024-01-31T18:00:00Z")); // February in Dhaka
  return ws;
}

test("11 unpaid weeks include leap day; snoozing a trial delays alerts, not its obligations", async (t) => {
  const { db, sql, settings } = fixture(t);
  const { api, rpc } = await moneyWorker(t, db, sql);
  const weekly = { name: "Classes", amount_minor: 123, cycle: "weekly", next_due_date: "2023-12-21" };
  const bill = await saveBill(db, settings, { ...weekly, status: "trial" });
  await snoozeBill(db, settings, bill.id, 30);
  for (const status of ["paused", "cancelled"]) await saveBill(db, settings, { ...weekly, status });
  const summary = await api("GET", "summary");
  assert.equal(summary.guardrails.unpaid_bills_this_month_minor, 11 * 123);
  assert.deepEqual((await rpc("get_money_summary", {})).guardrails, summary.guardrails);
  const result = await rpc("get_cashflow_forecast", { months: 1 });
  assert.deepEqual(result, await api("GET", "forecast?months=1"));
  assert.equal(result.forecast[0].bills_minor, 11 * 123);
  assert.deepEqual(result.forecast[0].bill_items.at(-1), {
    id: bill.id,
    name: weekly.name,
    due_date: "2024-02-29",
    amount_minor: 123,
  });
});

test("81 unpaid weeks land once, then only March dates in March; no extra reads for arrears", async (t) => {
  const { db, settings } = fixture(t);
  await saveBill(db, settings, { name: "Rent", amount_minor: 501, cycle: "weekly", next_due_date: "2022-08-18" });
  await getMoneySummary(db, settings); // Seed default categories before measuring reads.
  const tx = t.mock.method(db, "tx");
  const forecast = await getCashflowForecast(db, settings, 2);
  const summary = await getMoneySummary(db, settings);
  assert.equal(tx.mock.callCount(), 2);
  const dates = (month: MoneyForecastMonth) => month.bill_items.map((item) => item.due_date);
  assert.deepEqual(forecast.map(dates), [
    Array.from({ length: 81 }, (_, i) => new Date(Date.UTC(2022, 7, 18 + i * 7)).toISOString().slice(0, 10)),
    ["2024-03-07", "2024-03-14", "2024-03-21", "2024-03-28"],
  ]);
  assert.deepEqual(
    forecast.map((m) => m.bills_minor),
    [81 * 501, 4 * 501],
  );
  assert.equal(summary.guardrails.unpaid_bills_this_month_minor, 81 * 501);
  assert.equal(summary.guardrails.safe_to_spend_minor, -1_000_000 - 81 * 501);
});

test("monthly, quarterly and yearly cycles recover their anchor after short months", async (t) => {
  const { db, settings } = fixture(t);
  for (const [cycle, next_due_date, due_day] of [
    ["monthly", "2024-01-31", 31],
    ["quarterly", "2023-11-30", 31],
    ["yearly", "2020-02-29", 29],
  ] as const) {
    await saveBill(db, settings, { name: cycle, amount_minor: 101, cycle, next_due_date, due_day });
  }
  const forecast = await getCashflowForecast(db, settings, 4);
  const dates = (name: string) =>
    forecast.flatMap((m) => m.bill_items.filter((item) => item.name === name).map((item) => item.due_date));
  assert.deepEqual(dates("monthly"), ["2024-01-31", "2024-02-29", "2024-03-31", "2024-04-30", "2024-05-31"]);
  assert.deepEqual(dates("quarterly"), ["2023-11-30", "2024-02-29", "2024-05-31"]);
  assert.deepEqual(dates("yearly"), ["2020-02-29", "2021-02-28", "2022-02-28", "2023-02-28", "2024-02-29"]);
  assert.equal(
    (await getMoneySummary(db, settings, { month: "2024-01" })).guardrails.unpaid_bills_this_month_minor,
    6 * 101,
  );
  assert.deepEqual(
    forecast.map((m) => m.bills_minor),
    [9 * 101, 101, 101, 202],
  );
});

test("include savings and reserve only the larger of debt and all scheduled payments per card", async (t) => {
  const { db, settings } = fixture(t);
  const bank = await saveAccount(db, settings, { name: "Bank", type: "bank" });
  for (const [name, type, opening_balance_minor] of [
    ["Visa", "credit_card", -1050],
    ["Mastercard", "credit_card", -1300],
    ["DPS", "dps_fdr", 0],
  ] as const) {
    const account = await saveAccount(db, settings, { name, type, opening_balance_minor });
    await saveBill(db, settings, {
      name,
      amount_minor: 100,
      cycle: "weekly",
      next_due_date: "2023-12-21",
      account: bank.id,
      pay_to_account_id: account.id,
    });
  }
  assert.equal((await getMoneySummary(db, settings)).guardrails.unpaid_bills_this_month_minor, 1100 + 1300 + 1100);
  const forecast = await getCashflowForecast(db, settings, 1);
  assert.equal(forecast[0]?.bills_minor, 3 * 1100);
});

test("month stepping preserves four-digit ISO ordering across year 0999", async (t) => {
  const { db, settings } = fixture(t);
  await saveBill(db, settings, { name: "Monthly", amount_minor: 50, cycle: "monthly", next_due_date: "0999-11-30" });
  const summary = await getMoneySummary(db, settings, { month: "1000-01" });
  assert.equal(summary.guardrails.unpaid_bills_this_month_minor, 150);
});
