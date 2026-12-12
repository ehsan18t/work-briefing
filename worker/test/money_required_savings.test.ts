import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { MoneyForecastMonth } from "../../shared/types.ts";
import { saveAccount } from "../src/money.ts";
import { saveBill, snoozeBill } from "../src/money_plan.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function fixture(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  t.mock.method(Date, "now", () => Date.parse("2024-02-01T12:00:00Z"));
  const { api, rpc } = await moneyWorker(t, db, sql);
  const bank = await saveAccount(db, settings, { name: "Bank", type: "bank", opening_balance_minor: 10_000 });
  const dps = await saveAccount(db, settings, { name: "DPS", type: "dps_fdr" });
  const deposit = {
    name: "Deposit",
    amount_minor: 1000,
    account_id: bank.id,
    pay_to_account_id: dps.id,
    cycle: "monthly",
    next_due_date: "2024-02-15",
  };
  async function inspect() {
    const { guardrails } = await api("GET", "summary");
    assert.deepEqual((await rpc("get_money_summary", {})).guardrails, guardrails);
    const result = await api("GET", "forecast?months=2");
    assert.deepEqual(await rpc("get_cashflow_forecast", { months: 2 }), result);
    const forecast: MoneyForecastMonth[] = result.forecast;
    for (const m of forecast) {
      assert.equal(
        m.bills_minor,
        m.bill_items.reduce((sum, item) => sum + item.amount_minor, 0),
      );
      assert.equal(
        m.projected_free_minor,
        m.expected_income_minor - m.bills_minor - m.planned_minor - m.savings_target_minor,
      );
    }
    return { guardrails, forecast };
  }
  async function afford(amount_minor: number) {
    const result = await api("POST", "affordability", { amount_minor });
    assert.deepEqual(await rpc("check_affordability", { amount_minor }), result);
    return result;
  }
  return { db, settings, api, sql, deposit, inspect, afford };
}

test("required deposits are not discretionary, including with no target or a zero override", async (t) => {
  const { api, sql, deposit, inspect, afford } = await fixture(t);
  sql.exec("UPDATE settings SET data_json=json_remove(data_json, '$.money.default_monthly_savings_minor')");
  await api("POST", "bills", deposit);
  for (const target of [undefined, 0, 500, 1000, 1500]) {
    if (target !== undefined) await api("PUT", "monthly-target", { month: "2024-02", target_minor: target });
    const { guardrails: g, forecast } = await inspect();
    const extra = target === 1500 ? 500 : 0;
    assert.equal(g.monthly_savings_is_override, target !== undefined);
    assert.equal(g.monthly_savings_target_minor, target ?? 0);
    assert.equal(g.saved_this_month_minor, 0);
    assert.equal(g.unpaid_bills_this_month_minor, 1000);
    assert.equal(g.remaining_savings_target_minor, extra);
    assert.equal(g.safe_to_spend_minor, 9000 - extra);
    assert.equal(forecast[0]?.bills_minor, 1000);
    assert.equal(forecast[0]?.savings_target_minor, extra);
    assert.equal((await afford(9001)).verdict, "over_budget");
    if (extra) {
      const cut = await afford(9000);
      assert.equal(cut.verdict, "cuts_savings");
      assert.equal(cut.savings_remaining_after_minor, 1000);
    }
  }
});

test("arrears and snoozed trial deposits overlap only their own bucket, never paused deposits", async (t) => {
  const { db, settings, deposit, api, inspect } = await fixture(t);
  const weekly = { ...deposit, cycle: "weekly", next_due_date: "2024-01-25" };
  const bill = await saveBill(db, settings, { ...weekly, status: "trial" });
  await snoozeBill(db, settings, bill.id, 30);
  for (const status of ["paused", "cancelled"]) await saveBill(db, settings, { ...weekly, status });
  await api("PUT", "monthly-target", { month: "2024-02", target_minor: 5000 });
  const { guardrails, forecast } = await inspect();
  assert.equal(guardrails.unpaid_bills_this_month_minor, 6000);
  assert.equal(guardrails.safe_to_spend_minor, 4000);
  assert.deepEqual(
    forecast.map((m) => [m.bills_minor, m.savings_target_minor]),
    [
      [6000, 0],
      [4000, 996_000],
    ],
  );
  assert.deepEqual(
    forecast[0]?.bill_items.map((item) => item.due_date),
    ["2024-01-25", "2024-02-01", "2024-02-08", "2024-02-15", "2024-02-22", "2024-02-29"],
  );
});

test("paying one of two compulsory savings bills converts only that reserve to actual savings", async (t) => {
  const { api, deposit, inspect, afford } = await fixture(t);
  const { account } = await api("POST", "accounts", { name: "Savings", type: "savings" });
  await api("POST", "goals", { name: "Rainy day", target: 300, linked_account: account.id });
  const { bill } = await api("POST", "bills", { ...deposit, name: "Rainy day", pay_to_account_id: account.id });
  await api("POST", "bills", deposit);
  await api("PUT", "monthly-target", { month: "2024-02", target_minor: 2500 });
  for (const paid of [0, 1000, 2000]) {
    const { guardrails: g, forecast } = await inspect();
    assert.equal(g.monthly_savings_target_minor, 2500);
    assert.equal(g.saved_this_month_minor, paid);
    assert.equal(g.unpaid_bills_this_month_minor, 2000 - paid);
    assert.equal(g.remaining_savings_target_minor, 500);
    assert.equal(g.safe_to_spend_minor, 7500);
    assert.equal(forecast[0]?.bills_minor, 2000 - paid);
    assert.equal(forecast[0]?.savings_target_minor, 500);
    assert.equal(forecast[1]?.bills_minor, 2000);
    assert.equal(forecast[1]?.savings_target_minor, 998_000);
    assert.equal((await afford(8001)).verdict, "over_budget");
    const id = paid === 0 ? bill.id : forecast[0]?.bill_items[0]?.id;
    if (id) await api("POST", `bills/${id}/pay`, { expected_due_date: deposit.next_due_date });
  }
});
