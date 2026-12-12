import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { MoneyForecastMonth } from "../../shared/types.ts";
import { deleteTransaction, logTransaction, saveAccount } from "../src/money.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function fixture(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  t.mock.method(Date, "now", () => Date.parse("2025-12-31T18:01:00Z")); // January in Dhaka
  const { api, rpc } = await moneyWorker(t, db, sql);
  const bank = await saveAccount(db, settings, { name: "Bank", type: "bank" });
  async function income(month: string, amount_minor: number, category = "Salary") {
    const { transaction } = await logTransaction(db, settings, {
      kind: "income",
      account_id: bank.id,
      category,
      amount_minor,
      occurred_on: `${month}-01`,
    });
    return transaction.id;
  }
  async function forecast() {
    const result = await api("GET", "forecast?months=3");
    assert.deepEqual(await rpc("get_cashflow_forecast", { months: 3 }), result);
    return result.forecast.map((m: MoneyForecastMonth) => [
      m.month,
      m.expected_income_minor,
      m.ringfenced_income_minor,
    ]);
  }
  return { db, income, forecast };
}

test("only the last three completed income buckets inform the forecast across New Year", async (t) => {
  const { db, income, forecast } = await fixture(t);
  await income("2025-08", 90000);
  await income("2025-09", 100);
  await income("2025-11", 200);
  await income("2025-12", 250);
  await income("2025-12", 50);
  await income("2025-12", 5000, "Borrowing");
  await deleteTransaction(db, await income("2025-12", 6000));
  await income("2026-01", 20);
  await income("2026-02", 8000);
  await income("2026-03", 30);
  await income("2026-04", 99999);
  assert.deepEqual(await forecast(), [
    ["2026-01", 200, 0],
    ["2026-02", 8000, 8000],
    ["2026-03", 200, 30],
  ]);
});

test("no history contributes zero and sparse history averages only recorded months", async (t) => {
  const { income, forecast } = await fixture(t);
  await income("2026-01", 900);
  await income("2026-02", 700);
  assert.deepEqual(await forecast(), [
    ["2026-01", 900, 0],
    ["2026-02", 700, 700],
    ["2026-03", 0, 0],
  ]);
  await income("2025-01", 200);
  await income("2025-10", 301);
  assert.deepEqual(await forecast(), [
    ["2026-01", 900, 0],
    ["2026-02", 700, 700],
    ["2026-03", 251, 0],
  ]);
});
