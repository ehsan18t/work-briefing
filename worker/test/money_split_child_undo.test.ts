import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { deleteTransaction, listAccounts, logTransaction, saveAccount } from "../src/money.ts";
import { recordIou, settleIou } from "../src/money_plan.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function setup(t: TestContext) {
  const { db, sql, settings } = workspace();
  const { rest } = await moneyWorker(t, db, sql);
  const { id: account } = await saveAccount(db, settings, { name: "Wallet", type: "cash" });
  const { transaction } = await logTransaction(db, settings, {
    kind: "expense",
    account,
    amount: 60,
    my_share: 25,
    split_with: [
      { person: "Alex", amount: 20 },
      { person: "Sam", amount: 15 },
    ],
  });
  const shares = sql.prepare("SELECT id, source_tx_id FROM money_ious ORDER BY principal_minor DESC").all();
  assert.equal(shares.length, 2);
  const child = String(shares[0]?.source_tx_id);
  const iou = String(shares[0]?.id);
  const balance = async () => (await listAccounts(db)).find((a) => a.id === account)?.balance_minor;
  const snapshot = async () => ({
    balance: await balance(),
    rows: ["money_transactions", "money_ious", "money_domain_receipts", "money_audit_log"].map((table) =>
      sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ),
  });
  return { db, sql, settings, rest, account, root: transaction.id, child, iou, balance, snapshot };
}

test("a split share cannot be undone independently via the ledger or REST", async (t) => {
  const { db, rest, child, snapshot } = await setup(t);
  const before = await snapshot();
  assert.equal(before.balance, -6000);
  await assert.rejects(deleteTransaction(db, child), {
    status: 409,
    code: "split_share",
    message: /undo the original split/i,
  });
  assert.deepEqual(await snapshot(), before);
  const response = await rest("DELETE", `transactions/${child}`);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "split_share");
  assert.deepEqual(await snapshot(), before);
});

test("a settled share blocks root undo until the repayment is reversed, then the whole split unwinds", async (t) => {
  const { db, settings, sql, account, root, child, iou, balance, snapshot } = await setup(t);
  const payment = await settleIou(db, settings, iou, { account, amount: 20 });
  assert.ok(payment.transaction_id);
  const settled = await snapshot();
  assert.equal(settled.balance, -4000);
  await assert.rejects(deleteTransaction(db, child), { status: 409, code: "split_share" });
  await assert.rejects(deleteTransaction(db, root), { status: 409, code: "has_settlements" });
  assert.deepEqual(await snapshot(), settled);
  await deleteTransaction(db, payment.transaction_id);
  assert.equal(await balance(), -6000);
  await deleteTransaction(db, root);
  assert.equal(await balance(), 0);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM money_transactions WHERE deleted_at IS NULL").get()?.n, 0);
  assert.equal(
    sql.prepare("SELECT count(*) AS n FROM money_ious WHERE status = 'forgiven' AND remaining_minor = 0").get()?.n,
    2,
  );
});

test("a missing share receipt stays unverified and an unrelated loan still allows undo", async (t) => {
  const { db, sql, settings, account, child, snapshot, balance } = await setup(t);
  sql.prepare("DELETE FROM money_domain_receipts WHERE tx_id = ?").run(child);
  const before = await snapshot();
  await assert.rejects(deleteTransaction(db, child), { status: 409, code: "unverified_money_effect" });
  assert.deepEqual(await snapshot(), before);
  const loan = await recordIou(db, settings, { direction: "owed_to_me", person: "Alex", amount: 20, account });
  assert.ok(loan.transaction_id);
  await deleteTransaction(db, loan.transaction_id);
  assert.equal(await balance(), before.balance);
});

test("a failed root audit rolls back both split shares and their IOUs", async (t) => {
  const { db, sql, root, snapshot } = await setup(t);
  const before = await snapshot();
  sql.exec(`CREATE TEMP TRIGGER stop_undo AFTER INSERT ON money_audit_log
            BEGIN SELECT RAISE(ABORT, 'audit interrupted'); END`);
  await assert.rejects(deleteTransaction(db, root), /audit interrupted/);
  assert.deepEqual(await snapshot(), before);
});
