import assert from "node:assert/strict";
import { test } from "node:test";
import { moneyWorker, workspace } from "./money_fixture.ts";

test("bill payment amounts stay fixed across REST and MCP edits without blocking receipt notes", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, mcp, rpc } = await moneyWorker(t, db, sql);
  const { bill } = await api("POST", "bills", {
    name: "Heating",
    amount_kind: "variable",
    amount_minor: 900,
    next_due_date: "2040-01-31",
  });
  const first = await rpc("pay_bill", { id: bill.id, amount_minor: 1300 });
  const latest = await api("POST", `bills/${bill.id}/pay`, { amount_minor: 1700 });
  const path = `transactions/${latest.transaction_id}`;
  const snapshot = () => ({
    ledger: sql.prepare("SELECT * FROM money_transactions ORDER BY rowid").all(),
    bills: sql.prepare("SELECT * FROM money_bills ORDER BY rowid").all(),
    receipts: sql.prepare("SELECT * FROM money_domain_receipts ORDER BY rowid").all(),
    audit: sql.prepare("SELECT * FROM money_audit_log ORDER BY rowid").all(),
  });
  const before = snapshot();
  const response = await rest("PATCH", path, { amount_minor: 1900, note: "Revised invoice" });
  assert.equal(response.status, 422);
  assert.equal((await response.json()).error, "linked_edit");
  assert.deepEqual(snapshot(), before);

  const result = await mcp("tools/call", {
    name: "edit_transaction",
    arguments: { id: first.transaction_id, amount: 15, note: "Prior invoice" },
  });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).error, "linked_edit");
  assert.deepEqual(snapshot(), before);

  const noted = await api("PATCH", path, { note: "Invoice received" });
  assert.equal(noted.transaction.note, "Invoice received");
  const sameAmount = await rpc("edit_transaction", {
    id: latest.transaction_id,
    amount_minor: 1700,
    note: "Invoice filed",
  });
  assert.equal(sameAmount.transaction.note, "Invoice filed");
  assert.equal(sameAmount.transaction.amount_minor, 1700);
  const after = snapshot();
  assert.deepEqual(after.bills, before.bills);
  assert.deepEqual(after.receipts, before.receipts);

  const { transaction } = await rpc("log_transaction", { kind: "expense", amount_minor: 500 });
  const ordinary = await api("PATCH", `transactions/${transaction.id}`, { amount_minor: 700 });
  assert.equal(ordinary.transaction.amount_minor, 700);
});

test("a legacy payment keeps its original bill amount while a concurrent memo edit succeeds", async (t) => {
  const { db, sql } = workspace((legacy) => {
    legacy.exec(`INSERT INTO money_bills(id,name,expected_amount_minor,last_paid_amount_minor,due_day,next_due_date,created_at,updated_at)
      VALUES('BL-001','Water',900,900,31,'2040-01-31','2039-10-01','2039-12-01');
      INSERT INTO money_transactions(id,kind,amount_minor,bill_id,occurred_on,budget_month,created_at,updated_at)
      VALUES('TX-0001','expense',900,'BL-001','2039-12-01','2039-12','2039-12-01','2039-12-01');`);
  });
  const { rest, rpc } = await moneyWorker(t, db, sql);
  const [rejected, accepted] = await Promise.all([
    rest("PATCH", "transactions/TX-0001", { amount_minor: 1200, note: "Revised" }),
    rpc("edit_transaction", { id: "TX-0001", note: "Original invoice" }),
  ]);
  assert.equal(rejected.status, 422);
  assert.equal((await rejected.json()).error, "linked_edit");
  assert.equal(accepted.transaction.note, "Original invoice");
  const row = sql.prepare("SELECT * FROM money_transactions WHERE id = 'TX-0001'").get();
  assert.equal(row?.amount_minor, 900);
  assert.equal(row?.bill_id, "BL-001");
  assert.equal(row?.note, "Original invoice");
  assert.equal(row?.revision, 2);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_audit_log WHERE entity_id = 'TX-0001'").get()?.n, 1);
});
