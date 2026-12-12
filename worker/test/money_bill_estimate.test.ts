import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function setup(t: TestContext) {
  const { db, sql } = workspace();
  const routes = await moneyWorker(t, db, sql);
  const create = async (amount: number, fields = {}) =>
    (
      await routes.api("POST", "bills", {
        name: "Monthly bill",
        amount_kind: "variable",
        amount_minor: amount,
        next_due_date: "2040-01-31",
        ...fields,
      })
    ).bill.id;
  const estimate = async (id: string) =>
    (await routes.api("GET", "bills")).bills.find((b: { id: string }) => b.id === id).expected_amount_minor;
  return { ...routes, sql, create, estimate };
}

test("first variable payment undo restores the exact starting estimate across REST and MCP retries", async (t) => {
  const { api, rpc, create, estimate } = await setup(t);
  for (const initial of [0, 900]) {
    const id = await create(initial);
    const payment = { amount_minor: 1300, op_id: `monthly-${id}`, expected_due_date: "2040-01-31" };
    const first = await api("POST", `bills/${id}/pay`, payment);
    assert.equal(first.bill.expected_amount_minor, 1300);
    assert.equal((await rpc("pay_bill", { id, ...payment })).transaction_id, first.transaction_id);
    assert.equal((await api("POST", `bills/${id}/pay`, { expected_due_date: "2040-01-31" })).already_handled, true);
    await rpc("delete_transaction", { id: first.transaction_id, confirm: true });
    assert.equal(await estimate(id), initial);
  }
});

test("undo respects estimate decisions, including changes back to the paid value, without affecting another bill", async (t) => {
  const { api, rpc, create, estimate } = await setup(t);
  const other = await create(600);
  const saved = await rpc("pay_bill", { id: other, amount_minor: 1700 });
  for (const next of [0, 1300, 1500]) {
    const id = await create(900);
    const first = await rpc("pay_bill", { id, amount_minor: 1300 });
    await api("PATCH", `bills/${id}`, { amount_minor: 1600 });
    await api("PATCH", `bills/${id}`, { amount_minor: next });
    const second = await rpc("pay_bill", { id, amount_minor: 2100 });
    await api("DELETE", `transactions/${second.transaction_id}`);
    assert.equal(await estimate(id), next);
    await api("DELETE", `transactions/${first.transaction_id}`);
    assert.equal(await estimate(id), next);
  }
  await api("PATCH", `bills/${other}`, { notes: "Detail only", amount_kind: "variable", amount_minor: 1700 });
  await api("DELETE", `transactions/${saved.transaction_id}`);
  assert.equal(await estimate(other), 600);
});

test("fixed bills, changed kinds and legacy payments without a preimage retain their current estimates", async (t) => {
  const { api, rpc, sql, create, estimate } = await setup(t);
  const fixed = await create(700, { amount_kind: "fixed" });
  const f = await rpc("pay_bill", { id: fixed, amount_minor: 1100 });
  await api("DELETE", `transactions/${f.transaction_id}`);
  assert.equal(await estimate(fixed), 700);
  for (const legacy of [true, false]) {
    const id = await create(900);
    const p = await rpc("pay_bill", { id, amount_minor: 1300 });
    if (legacy) {
      sql.prepare("DELETE FROM money_meta WHERE key = ?").run(`bill-estimate:${p.transaction_id}`);
    } else {
      await api("PATCH", `bills/${id}`, { amount_kind: "fixed" });
      await api("PATCH", `bills/${id}`, { amount_kind: "variable" });
    }
    await api("DELETE", `transactions/${p.transaction_id}`);
    assert.equal(await estimate(id), 1300);
  }
});

test("the estimate, savings transfer and manual override each commit or roll back together", async (t) => {
  const { sql, api, rest, rpc, create, estimate } = await setup(t);
  const { account: bank } = await api("POST", "accounts", { name: "Checking", type: "bank", opening_balance: 200 });
  const { account: savings } = await api("POST", "accounts", { name: "Reserve", type: "savings" });
  await api("POST", "goals", { name: "Rainy day", target: 300, linked_account: savings.id });
  const id = await create(450, { account_id: bank.id, pay_to_account_id: savings.id });
  t.mock.method(console, "error", () => {});
  sql.exec(`CREATE TEMP TRIGGER stop_capture AFTER INSERT ON money_meta WHEN NEW.key GLOB 'bill-estimate:*'
            BEGIN SELECT RAISE(ABORT, 'interrupted capture'); END`);
  assert.equal((await rest("POST", `bills/${id}/pay`, { amount_minor: 1400 })).status, 500);
  assert.equal(await estimate(id), 450);
  for (const table of ["money_transactions", "money_domain_receipts", "money_savings_contributions"]) {
    assert.equal(sql.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);
  }
  sql.exec("DROP TRIGGER stop_capture");
  const paid = await rpc("pay_bill", { id, amount_minor: 1400 });
  assert.equal((await api("GET", "goals")).goals[0].saved_minor, 1400);
  sql.exec(`CREATE TEMP TRIGGER stop_edit AFTER DELETE ON money_meta WHEN OLD.key GLOB 'bill-estimate:*'
            BEGIN SELECT RAISE(ABORT, 'interrupted edit'); END`);
  assert.equal((await rest("PATCH", `bills/${id}`, { amount_minor: 1900 })).status, 500);
  assert.equal(await estimate(id), 1400);
  sql.exec("DROP TRIGGER stop_edit");
  await api("DELETE", `transactions/${paid.transaction_id}`);
  assert.equal(await estimate(id), 450);
  assert.equal((await api("GET", "goals")).goals[0].saved_minor, 0);
});

test("same-second payments remain in posting order when the transaction number grows a digit", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2039-12-01T12:00:00Z") });
  const { api, rpc, sql, create, estimate } = await setup(t);
  sql.exec("INSERT INTO money_meta(key, value) VALUES ('seq:TX','9999')");
  const id = await create(600);
  const first = await rpc("pay_bill", { id, amount_minor: 800 });
  const second = await rpc("pay_bill", { id, amount_minor: 1200 });
  assert.deepEqual([first.transaction_id, second.transaction_id], ["TX-9999", "TX-10000"]);
  await api("DELETE", `transactions/${second.transaction_id}`);
  assert.equal(await estimate(id), 800);
  await api("DELETE", `transactions/${first.transaction_id}`);
  assert.equal(await estimate(id), 600);
});

test("undo restores inactive variable estimates without changing status or schedule", async (t) => {
  const { api, rpc, create } = await setup(t);
  for (const [initial, status] of [
    ["paused", "paused"],
    ["active", "paused"],
    ["trial", "cancelled"],
  ] as const) {
    for (const manual of [false, true]) {
      const id = await create(900, { status: initial, soft_days_before: 5 });
      const payment = await rpc("pay_bill", { id, amount_minor: 1300 });
      const before =
        initial === status && !manual
          ? payment.bill
          : (
              await api("PATCH", `bills/${id}`, {
                status,
                next_due_date: "2040-05-12",
                ...(manual ? { amount_minor: 1700 } : {}),
              })
            ).bill;
      await api("DELETE", `transactions/${payment.transaction_id}`);
      const after = (await api("GET", "bills?all=true")).bills.find((b: { id: string }) => b.id === id);
      assert.equal(after.expected_amount_minor, manual ? 1700 : 900);
      assert.equal(after.status, status);
      assert.equal(after.next_due_date, before.next_due_date);
      assert.equal(after.next_soft_due_date, before.next_soft_due_date);
      assert.equal(after.revision, before.revision + (manual ? 0 : 1));
    }
  }
});
