import assert from "node:assert/strict";
import { test } from "node:test";
import type { Stmt } from "../src/db.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

for (const direction of ["owed_to_me", "i_owe"]) {
  test(`undo reverses only cash on a forgiven IOU (${direction})`, async (t) => {
    const { db, sql } = workspace();
    const { api, rest, rpc } = await moneyWorker(t, db, sql);
    const { account } = await api("POST", "accounts", { name: "Bank", type: "bank", opening_balance: 500 });
    const balance = async () => (await api("GET", "accounts")).accounts[0].balance_minor;
    const { iou } = await rpc("record_iou", { person: "Jo", direction, amount: 100, account: account.id });
    const id = iou.id;
    const sign = direction === "owed_to_me" ? 1 : -1;
    const opened = 50000 - sign * 10000;
    const { transaction_id } = await api("POST", `ious/${id}/settle`, { amount: 40, account: account.id });
    await rpc("settle_iou", { id, forgive: true });
    assert.equal(await balance(), opened + sign * 4000);
    const undo = await rpc("delete_transaction", { id: transaction_id, confirm: true });
    assert.deepEqual(undo.reversed, [`IOU ${id} repayment reversed`]);
    assert.equal((await rest("DELETE", `transactions/${transaction_id}`)).status, 404);
    assert.equal(await balance(), opened);
    const row = sql.prepare("SELECT * FROM money_ious WHERE id = ?").get(id);
    assert.equal(row?.status, "forgiven");
    assert.equal(row?.remaining_minor, 0);
    assert.equal(row?.revision, 4);
    const audit = sql.prepare("SELECT action FROM money_audit_log WHERE entity_id = ? AND action = ?");
    assert.equal(audit.all(id, "forgive").length, 1);
    assert.equal(audit.all(transaction_id, "delete").length, 1);
  });
}

test("a write-off committed after the undo pre-read still wins", async (t) => {
  const { db, sql } = workspace();
  const { api, rpc } = await moneyWorker(t, db, sql);
  const { iou } = await api("POST", "ious", { person: "Jo", direction: "i_owe", amount: 100 });
  const { transaction_id } = await rpc("settle_iou", { id: iou.id, amount: 40 });
  const tx = db.tx.bind(db);
  t.mock.method(db, "tx", async (writes: readonly Stmt[], guard?: Stmt, mode?: "write" | "read") => {
    if (writes.some((s) => s.sql.includes("UPDATE money_transactions SET deleted_at"))) {
      await api("POST", `ious/${iou.id}/forgive`, {});
    }
    return tx(writes, guard, mode);
  });
  await api("DELETE", `transactions/${transaction_id}`);
  const row = sql.prepare("SELECT * FROM money_ious WHERE id = ?").get(iou.id);
  assert.equal(row?.status, "forgiven");
  assert.equal(row?.remaining_minor, 0);
  assert.equal(row?.revision, 4);
});

test("ordinary settled and partial IOUs still recover outstanding debt on undo", async (t) => {
  const { db, sql } = workspace();
  const { api, rpc } = await moneyWorker(t, db, sql);
  const { iou } = await api("POST", "ious", { person: "Jo", direction: "i_owe", amount: 100 });
  const first = await rpc("settle_iou", { id: iou.id, amount: 40 });
  const last = await rpc("settle_iou", { id: iou.id });
  const debt = sql.prepare("SELECT status, remaining_minor FROM money_ious WHERE id = ?");
  await api("DELETE", `transactions/${last.transaction_id}`);
  assert.deepEqual({ ...debt.get(iou.id) }, { status: "partial", remaining_minor: 6000 });
  await api("DELETE", `transactions/${first.transaction_id}`);
  assert.deepEqual({ ...debt.get(iou.id) }, { status: "open", remaining_minor: 10000 });
});
