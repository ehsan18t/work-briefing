import assert from "node:assert/strict";
import { test } from "node:test";
import { moneyWorker, workspace } from "./money_fixture.ts";

test("goal projections respect an explicit zero target without resetting historical pace", async (t) => {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  t.mock.method(Date, "now", () => Date.parse("2024-02-10T12:00:00Z"));
  const { api, rpc } = await moneyWorker(t, db, sql);
  const { account } = await api("POST", "accounts", { name: "Bank", type: "bank", opening_balance_minor: 3_000_000 });
  const { goal } = await api("POST", "goals", { name: "Reserve", target_minor: 2_500_000 });
  await api("POST", `goals/${goal.id}/contribute`, {
    kind: "earmark",
    account: account.id,
    amount_minor: 500_000,
    month: "2024-01",
  });

  async function inspect() {
    const { goals } = await api("GET", "goals");
    assert.deepEqual((await api("GET", "summary")).goals, goals);
    assert.deepEqual((await rpc("get_money_summary", {})).goals, goals);
    assert.deepEqual((await rpc("get_savings_goals", {})).goals, goals);
    return goals[0];
  }

  for (const [target, months, eta] of [
    [undefined, 2, "2024-04"],
    [750_000, 3, "2024-05"],
    [0, null, null],
  ] as const) {
    if (target !== undefined) await api("PUT", "monthly-target", { month: "2024-02", target_minor: target });
    const reserve = await inspect();
    assert.equal(reserve.avg_monthly_saved_minor, 500_000);
    assert.equal(reserve.actual_eta_months, 4);
    assert.equal(reserve.actual_eta_month, "2024-06");
    assert.equal(reserve.planned_eta_months, months);
    assert.equal(reserve.planned_eta_month, eta);
  }

  await api("PATCH", `goals/${goal.id}`, { opening_saved_minor: 2_000_000 });
  const funded = await inspect();
  assert.equal(funded.planned_eta_months, 0);
  assert.equal(funded.planned_eta_month, "2024-02");
  assert.equal(funded.actual_eta_months, 0);
});
