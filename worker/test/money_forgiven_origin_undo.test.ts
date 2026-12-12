import assert from "node:assert/strict";
import { test } from "node:test";
import type { Stmt } from "../src/db.ts";
import { deleteTransaction, listAccounts, logTransaction, saveAccount } from "../src/money.ts";
import { recordIou, settleIou } from "../src/money_plan.ts";
import { workspace } from "./money_fixture.ts";

async function setup(split: boolean) {
  const { db, sql, settings } = workspace();
  const { id: account } = await saveAccount(db, settings, { name: "Wallet", type: "cash" });
  const root = split
    ? (
        await logTransaction(db, settings, {
          kind: "expense",
          amount: 50,
          account,
          split_with: [
            { person: "Jo", amount: 20 },
            { person: "Sam", amount: 10 },
          ],
        })
      ).transaction.id
    : (await recordIou(db, settings, { direction: "owed_to_me", person: "Jo", amount: 20, account })).transaction_id;
  assert.ok(root);
  const id = String(sql.prepare("SELECT id FROM money_ious WHERE person = 'Jo'").get()?.id);
  const pay = async (amount: number) => {
    const { transaction_id } = await settleIou(db, settings, id, { account, amount });
    assert.ok(transaction_id);
    return transaction_id;
  };
  const forgive = () => settleIou(db, settings, id, { forgive: true });
  const snapshot = () =>
    ["money_transactions", "money_ious", "money_domain_receipts", "money_audit_log"].map((table) =>
      sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    );
  return { db, sql, root, id, pay, forgive, snapshot };
}

for (const split of [false, true]) {
  const label = split ? "split root" : "IOU origin";
  test(`${label}: forgiveness alone allows exactly one undo`, async () => {
    const { db, sql, root, id, forgive, snapshot } = await setup(split);
    await forgive();
    const undo = await deleteTransaction(db, root);
    assert.deepEqual(undo.reversed, [split ? "2 split receivables" : `IOU ${id} cancelled`]);
    assert.equal((await listAccounts(db))[0]?.balance_minor, 0);
    assert.equal(sql.prepare("SELECT count(*) AS n FROM money_transactions WHERE deleted_at IS NULL").get()?.n, 0);
    assert.equal(
      sql.prepare("SELECT count(*) AS n FROM money_ious WHERE status='forgiven' AND remaining_minor=0").get()?.n,
      split ? 2 : 1,
    );
    assert.equal(
      sql.prepare("SELECT count(*) AS n FROM money_audit_log WHERE entity_id=? AND action='delete'").get(root)?.n,
      1,
    );
    const after = snapshot();
    await assert.rejects(deleteTransaction(db, root), { status: 404 });
    assert.deepEqual(snapshot(), after);
  });

  for (const amount of [5, 20]) {
    test(`${label}: a live ${amount}/20 payment blocks undo until reversed`, async () => {
      const { db, root, pay, forgive, snapshot } = await setup(split);
      const payment = await pay(amount);
      const blocked = async () => {
        const before = snapshot();
        await assert.rejects(deleteTransaction(db, root), { code: "has_settlements" });
        assert.deepEqual(snapshot(), before);
      };
      await blocked();
      if (amount < 20) {
        await forgive();
        await blocked();
      }
      await deleteTransaction(db, payment);
      await deleteTransaction(db, root);
      assert.equal((await listAccounts(db))[0]?.balance_minor, 0);
    });
  }

  test(`${label}: a repayment followed by forgiveness wins against a stale undo`, async (t) => {
    const { db, root, pay, forgive, snapshot } = await setup(split);
    const tx = db.tx.bind(db);
    let winner: ReturnType<typeof snapshot> | undefined;
    t.mock.method(db, "tx", async (writes: readonly Stmt[], guard?: Stmt, mode?: "write" | "read") => {
      if (writes[0]?.sql.includes("UPDATE money_transactions SET deleted_at")) {
        await pay(5);
        await forgive();
        winner = snapshot();
      }
      return tx(writes, guard, mode);
    });
    await assert.rejects(deleteTransaction(db, root), { code: "has_settlements" });
    assert.deepEqual(snapshot(), winner);
  });

  test(`${label}: an unverified live payment is not evidence of a clean write-off`, async () => {
    const { db, sql, root, pay, forgive, snapshot } = await setup(split);
    const payment = await pay(5);
    await forgive();
    sql.prepare("DELETE FROM money_domain_receipts WHERE tx_id=?").run(payment);
    const before = snapshot();
    await assert.rejects(deleteTransaction(db, root), { code: "unverified_money_effect" });
    assert.deepEqual(snapshot(), before);
  });

  test(`${label}: forgiveness cannot certify a missing origin receipt`, async () => {
    const { db, sql, root, id, forgive, snapshot } = await setup(split);
    await forgive();
    sql
      .prepare("DELETE FROM money_domain_receipts WHERE tx_id = (SELECT source_tx_id FROM money_ious WHERE id = ?)")
      .run(id);
    const before = snapshot();
    await assert.rejects(deleteTransaction(db, root), { code: "unverified_money_effect" });
    assert.deepEqual(snapshot(), before);
  });

  test(`${label}: a failed audit rolls back the whole reversal`, async () => {
    const { db, sql, root, forgive, snapshot } = await setup(split);
    await forgive();
    const before = snapshot();
    sql.exec("CREATE TEMP TRIGGER fail AFTER INSERT ON money_audit_log BEGIN SELECT RAISE(ABORT, 'audit failed'); END");
    await assert.rejects(deleteTransaction(db, root), /audit failed/);
    assert.deepEqual(snapshot(), before);
  });
}
