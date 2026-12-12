import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Stmt } from "../src/db.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function setup(t: TestContext) {
  const { db, sql } = workspace();
  const routes = await moneyWorker(t, db, sql);
  const { bill } = await routes.api("POST", "bills", {
    name: "Electricity",
    amount_kind: "variable",
    next_due_date: "2040-01-31",
    soft_days_before: 5,
  });
  const snapshot = () =>
    [
      "money_bills",
      "money_transactions",
      "money_domain_receipts",
      "money_savings_contributions",
      "money_audit_log",
    ].map((table) => sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());

  // Commit another ordinary request after Undo has calculated its proposed changes
  // but before its guarded transaction starts. The losing request must write nothing.
  async function overlap<T>(undo: () => Promise<T>, winner: () => Promise<void>) {
    const tx = db.tx.bind(db);
    let committed: ReturnType<typeof snapshot> | undefined;
    let entered = false;
    const barrier = t.mock.method(db, "tx", async (stmts: readonly Stmt[], guard?: Stmt) => {
      if (!entered && stmts.some((s) => s.sql.includes("UPDATE money_transactions SET deleted_at"))) {
        entered = true;
        await winner();
        committed = snapshot();
      }
      return tx(stmts, guard);
    });
    try {
      const result = await undo();
      assert.ok(committed);
      assert.deepEqual(snapshot(), committed);
      return result;
    } finally {
      barrier.mock.restore();
    }
  }

  return { ...routes, bill, overlap };
}

test("a later payment keeps its schedule and amounts when a concurrent REST undo loses", async (t) => {
  const { api, rest, rpc, bill, overlap } = await setup(t);
  const first = await api("POST", `bills/${bill.id}/pay`, { amount_minor: 800 });
  const response = await overlap(
    () => rest("DELETE", `transactions/${first.transaction_id}`),
    async () => {
      const second = await rpc("pay_bill", { id: bill.id, amount_minor: 1200 });
      assert.equal(second.bill.next_due_date, "2040-03-31");
      assert.equal(second.bill.expected_amount_minor, 1200);
      assert.equal(second.bill.last_paid_amount_minor, 1200);
    },
  );
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "bill_changed");
});

test("an edited bill keeps its manual schedule and estimate when an MCP undo loses", async (t) => {
  const { api, mcp, rpc, bill, overlap } = await setup(t);
  const first = await rpc("pay_bill", { id: bill.id, amount_minor: 800 });
  const response = await overlap(
    () => mcp("tools/call", { name: "delete_transaction", arguments: { id: first.transaction_id, confirm: true } }),
    async () => {
      const updated = await api("PATCH", `bills/${bill.id}`, { next_due_date: "2040-04-12", amount_minor: 1300 });
      assert.equal(updated.bill.next_due_date, "2040-04-12");
      assert.equal(updated.bill.expected_amount_minor, 1300);
    },
  );
  assert.equal(response.isError, true);
  assert.equal(JSON.parse(response.content[0].text).error, "bill_changed");
});

test("changing only the prior payment history also requires a fresh undo decision", async (t) => {
  const { api, rest, rpc, bill, overlap } = await setup(t);
  const first = await rpc("pay_bill", { id: bill.id, amount_minor: 800 });
  const second = await rpc("pay_bill", { id: bill.id, amount_minor: 1100 });
  const response = await overlap(
    () => rest("DELETE", `transactions/${second.transaction_id}`),
    async () => {
      await rpc("delete_transaction", { id: first.transaction_id, confirm: true });
      assert.equal((await api("GET", "bills")).bills[0].revision, second.bill.revision);
    },
  );
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "bill_changed");
  const undone = await api("DELETE", `transactions/${second.transaction_id}`);
  assert.equal(undone.deleted.id, second.transaction_id);
  assert.equal((await api("GET", "bills")).bills[0].last_paid_amount_minor, null);
});

test("an estimate-only edit invalidates the pending undo even with identical due date and payment IDs", async (t) => {
  const { api, rpc, rest, bill, overlap } = await setup(t);
  const payment = await rpc("pay_bill", { id: bill.id, amount_minor: 800 });
  const response = await overlap(
    () => rest("DELETE", `transactions/${payment.transaction_id}`),
    async () => {
      const updated = await api("PATCH", `bills/${bill.id}`, { amount_minor: 1500 });
      assert.equal(updated.bill.next_due_date, payment.bill.next_due_date);
      assert.equal(updated.bill.expected_amount_minor, 1500);
    },
  );
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "bill_changed");
});
