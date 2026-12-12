import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Stmt } from "../src/db.ts";
import { assignTransactionAccounts, editTransaction, listAccounts, logTransaction, saveAccount } from "../src/money.ts";
import { recordIou, settleIou } from "../src/money_plan.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function setup(t: TestContext) {
  const { db, sql, settings } = workspace();
  const { api, rpc } = await moneyWorker(t, db, sql);
  const { id: a } = await saveAccount(db, settings, { name: "Cash", type: "cash" });
  const { id: b } = await saveAccount(db, settings, { name: "Bank", type: "bank" });
  const { transaction } = await logTransaction(db, settings, {
    kind: "expense",
    account: a,
    amount: 60,
    my_share: 25,
    split_with: [
      { person: "Alex", amount: 20 },
      { person: "Sam", amount: 15 },
    ],
  });
  const root = transaction.id;
  const ious = () => sql.prepare("SELECT * FROM money_ious ORDER BY id").all();
  const [first, second] = ious();
  assert.ok(first && second);
  const share = String(first.source_tx_id);
  const other = String(second.source_tx_id);
  const tx = (id: string) => sql.prepare("SELECT * FROM money_transactions WHERE id = ?").get(id);
  const snapshot = () =>
    ["money_transactions", "money_ious", "money_domain_receipts", "money_audit_log"].map((table) =>
      sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    );
  const edit = (id: string, account: string | null) => api("PATCH", `transactions/${id}`, { account });
  return { db, sql, settings, api, rpc, a, b, root, share, other, tx, ious, snapshot, edit };
}

test("REST moves both split IOUs and returns the new repayment default without moving a prior payment", async (t) => {
  const { db, sql, settings, rpc, a, b, root, tx, ious, edit } = await setup(t);
  const id = String(ious()[0]?.id);
  const payment = await settleIou(db, settings, id, { account: a, amount: 5 });
  assert.ok(payment.transaction_id);
  const paid = tx(payment.transaction_id);
  sql.exec("UPDATE money_ious SET updated_at = 'before'");
  const before = ious();
  await edit(root, b);
  const after = ious();
  for (const [index, row] of before.entries()) {
    const origin = tx(String(row.source_tx_id));
    assert.equal(origin?.account_id, b);
    assert.notEqual(origin?.updated_at, "before");
    assert.deepEqual(
      { ...after[index] },
      {
        ...row,
        account_id: b,
        revision: Number(row.revision) + 1,
        updated_at: origin?.updated_at,
      },
    );
  }
  assert.deepEqual(tx(payment.transaction_id), paid);
  const balances = new Map((await listAccounts(db)).map((account) => [account.id, account.balance_minor]));
  assert.equal(balances.get(a), 500);
  assert.equal(balances.get(b), -6000);
  const result = await rpc("list_ious", {});
  assert.equal(result.ious.find((iou: { id: string }) => iou.id === id).account_id, b);
  await edit(root, b);
  assert.deepEqual(ious(), after);
});

test("MCP clears a split, bulk assigns both shares and skips the stale direct request in the same batch", async (t) => {
  const { rpc, root, share, a, b, ious, tx, sql } = await setup(t);
  await rpc("edit_transaction", { id: root, account: null });
  assert.deepEqual(
    ious().map((row) => row.account_id),
    [null, null],
  );
  const result = await rpc("assign_transaction_accounts", {
    assignments: [
      { id: root, account: b },
      { id: share, account: a },
    ],
  });
  assert.equal(result.updated[0].id, root);
  assert.equal(result.errors[0].id, share);
  assert.deepEqual(
    ious().map((row) => [row.account_id, row.revision]),
    [
      [b, 3],
      [b, 3],
    ],
  );
  assert.equal(tx(share)?.account_id, b);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM money_audit_log WHERE action = 'edit'").get()?.n, 2);
});

test("direct edits and bulk share assignments stay local; bulk root skips assigned siblings, explicit root moves them", async (t) => {
  const { api, root, share, other, a, b, ious, tx, edit } = await setup(t);
  await edit(root, null);
  await api("POST", "transactions/assign-accounts", {
    assignments: [
      { id: share, account: b },
      { id: root, account: a },
    ],
  });
  assert.deepEqual(
    ious().map((row) => row.account_id),
    [b, a],
  );
  assert.equal(tx(share)?.account_id, b);
  await edit(share, null);
  assert.deepEqual(
    ious().map((row) => row.account_id),
    [null, a],
  );
  assert.equal(tx(other)?.account_id, a);
  await edit(root, b);
  assert.deepEqual(
    ious().map((row) => row.account_id),
    [b, b],
  );
});

test("a stale bulk root cannot update receivables or write an audit", async (t) => {
  const { db, root, b, rpc, sql, snapshot, edit } = await setup(t);
  await edit(root, null);
  const run = db.tx.bind(db);
  let expected = snapshot();
  const barrier = t.mock.method(db, "tx", async (stmts: readonly Stmt[], guard?: Stmt, mode?: "write" | "read") => {
    if (stmts.some((stmt) => stmt.sql.includes("UPDATE money_transactions"))) {
      barrier.mock.restore();
      sql.prepare("UPDATE money_transactions SET revision = revision + 1 WHERE id = ?").run(root);
      expected = snapshot();
    }
    return run(stmts, guard, mode);
  });
  const result = await rpc("assign_transaction_accounts", { assignments: [{ id: root, account: b }] });
  assert.equal(result.errors[0].id, root);
  assert.deepEqual(snapshot(), expected);
});

test("legacy links, mismatched sources and unrelated loans cannot redirect split receivables", async (t) => {
  const { db, settings, root, share, other, a, b, ious, sql, edit } = await setup(t);
  const loan = await recordIou(db, settings, { direction: "owed_to_me", person: "Alex", amount: 20, account: a });
  assert.ok(loan.transaction_id);
  sql.prepare("UPDATE money_ious SET source_tx_id = ? WHERE source_tx_id = ?").run(loan.transaction_id, share);
  sql.prepare("DELETE FROM money_domain_receipts WHERE tx_id = ?").run(other);
  const before = ious();
  await edit(root, b);
  await edit(other, b);
  assert.deepEqual(ious(), before);
});

test("an IOU write failure rolls back both an edit and a mixed assignment batch", async (t) => {
  const { db, settings, root, a, b, snapshot, sql, edit } = await setup(t);
  await edit(root, null);
  const ordinary = await logTransaction(db, settings, { kind: "expense", amount: 2 });
  sql.exec("CREATE TEMP TRIGGER stop_sync BEFORE UPDATE ON money_ious BEGIN SELECT RAISE(ABORT, 'sync failed'); END");
  const before = snapshot();
  await assert.rejects(editTransaction(db, settings, root, { account: a }), /sync failed/);
  assert.deepEqual(snapshot(), before);
  await assert.rejects(
    assignTransactionAccounts(db, settings, [
      { id: ordinary.transaction.id, account: a },
      { id: root, account: b },
    ]),
    /sync failed/,
  );
  assert.deepEqual(snapshot(), before);
});

test("an unchanged share is not a backfill target and already aligned IOUs do not advance", async (t) => {
  const { root, share, other, a, b, tx, sql, edit, ious } = await setup(t);
  await edit(share, b);
  sql.prepare("UPDATE money_ious SET account_id = ? WHERE source_tx_id = ?").run(a, share);
  sql.prepare("UPDATE money_ious SET account_id = ? WHERE source_tx_id = ?").run(b, other);
  const unchanged = tx(share);
  const before = ious();
  await edit(root, b);
  assert.deepEqual(tx(share), unchanged);
  assert.equal(tx(other)?.account_id, b);
  assert.deepEqual(ious(), before);
});

test("a direct share needs a live certified root and the matching detail", async (t) => {
  const { root, share, other, b, sql, edit, ious } = await setup(t);
  const before = ious();
  sql.prepare("UPDATE money_domain_receipts SET detail_id = 'different' WHERE tx_id = ?").run(share);
  await edit(share, b);
  sql.prepare("DELETE FROM money_domain_receipts WHERE tx_id = ?").run(root);
  await edit(other, b);
  assert.deepEqual(ious(), before);
});
