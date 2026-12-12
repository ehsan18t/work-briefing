import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Stmt } from "../src/db.ts";
import { assignTransactionAccounts, listAccounts, logTransaction, saveAccount } from "../src/money.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function setup(t: TestContext) {
  const { db, sql, settings } = workspace();
  const { api, rpc, rest } = await moneyWorker(t, db, sql);
  const a = await saveAccount(db, settings, { name: "First", type: "cash" });
  const b = await saveAccount(db, settings, { name: "Second", type: "bank" });
  const assign = (id: string, account = a.id) => ({ id, account });
  const expense = async (amount: number) =>
    (await logTransaction(db, settings, { kind: "expense", amount })).transaction.id;
  const split = async () => {
    const { transaction } = await logTransaction(db, settings, {
      kind: "expense",
      amount: 60,
      my_share: 35,
      split_with: [{ person: "Guest", amount: 25 }],
    });
    const share = sql
      .prepare("SELECT tx_id FROM money_domain_receipts WHERE operation = 'split_share' AND target_id = ?")
      .get(transaction.split_group_id);
    assert.ok(share);
    return { root: transaction.id, member: String(share.tx_id) };
  };
  const state = (id: string) =>
    sql.prepare("SELECT account_id, revision, deleted_at FROM money_transactions WHERE id = ?").get(id);
  const edits = (id: string) =>
    sql.prepare("SELECT COUNT(*) AS n FROM money_audit_log WHERE entity_id = ? AND action = 'edit'").get(id)?.n;
  const balance = async (id: string) => (await listAccounts(db)).find((acc) => acc.id === id)?.balance_minor;
  // Finish a normal edit in the gap between reading the queue and taking the write lock.
  function beforeWrite(winner: () => Promise<void>) {
    const tx = db.tx.bind(db);
    const barrier = t.mock.method(db, "tx", async (stmts: readonly Stmt[], guard?: Stmt, mode?: "write" | "read") => {
      if (stmts.some((s) => s.sql.includes("UPDATE money_transactions"))) {
        barrier.mock.restore();
        await winner();
      }
      return tx(stmts, guard, mode);
    });
  }
  return { db, sql, settings, api, rpc, rest, a, b, assign, expense, split, state, edits, balance, beforeWrite };
}

test("REST assigns once per ID; retries through MCP leave balances and edits intact", async (t) => {
  const { api, rpc, rest, a, b, assign, expense, state, edits, balance } = await setup(t);
  const id = await expense(12);
  const path = "transactions/assign-accounts";
  const batch = await api("POST", path, { assignments: [assign(id), assign(id, b.id)] });
  assert.equal(batch.updated.length, 1);
  assert.equal(batch.updated[0].account_id, a.id);
  assert.equal(batch.errors.length, 1);
  const after = state(id);
  const retry = await rpc("assign_transaction_accounts", { assignments: [assign(id, b.id)] });
  assert.deepEqual(retry.updated, []);
  assert.equal(retry.errors[0].id, id);
  assert.deepEqual(state(id), after);
  assert.equal(edits(id), 1);
  assert.equal(await balance(a.id), -1200);
  assert.equal(await balance(b.id), 0);
  await api("PATCH", `transactions/${id}`, { account: b.id });
  assert.equal(await balance(a.id), 0);
  assert.equal(await balance(b.id), -1200);
  assert.equal((await rest("POST", path, { assignments: Array(51).fill(assign(id)) })).status, 422);
});

test("MCP mixed batch reports only its own writes when another request assigns or deletes first", async (t) => {
  const { api, rpc, b, assign, expense, state, edits, beforeWrite } = await setup(t);
  const taken = await expense(10);
  const removed = await expense(20);
  const fresh = await expense(30);
  beforeWrite(async () => {
    await api("PATCH", `transactions/${taken}`, { account: b.id });
    await api("DELETE", `transactions/${removed}`);
  });
  const result = await rpc("assign_transaction_accounts", {
    assignments: [assign(taken), assign(fresh), assign(removed)],
  });
  assert.deepEqual(
    result.updated.map((row: { id: string }) => row.id),
    [fresh],
  );
  assert.deepEqual(
    result.errors.map((row: { id: string }) => row.id),
    [taken, removed],
  );
  assert.equal(state(taken)?.account_id, b.id);
  assert.ok(state(removed)?.deleted_at);
  assert.equal(edits(taken), 1);
  assert.equal(edits(removed), 0);
  assert.equal(edits(fresh), 1);
});

test("a stale split root cannot propagate; a later assignment preserves an independently assigned share", async (t) => {
  const { api, rpc, a, b, assign, split, state, edits, beforeWrite, balance } = await setup(t);
  const { root, member } = await split();
  const original = state(member);
  beforeWrite(async () => {
    await api("PATCH", `transactions/${root}`, { note: "Revised" });
  });
  const result = await rpc("assign_transaction_accounts", { assignments: [assign(root)] });
  assert.deepEqual(result.updated, []);
  assert.equal(result.errors[0].id, root);
  assert.equal(edits(root), 1);
  assert.deepEqual(state(member), original);
  await api("PATCH", `transactions/${member}`, { account: b.id });
  const assigned = state(member);
  const retry = await rpc("assign_transaction_accounts", { assignments: [assign(root)] });
  assert.deepEqual(retry.errors, []);
  assert.deepEqual(state(member), assigned);
  assert.equal(await balance(a.id), -3500);
  assert.equal(await balance(b.id), -2500);
});

test("a failed share write rolls back the batch and its audits; retry propagates only once", async (t) => {
  const { sql, db, settings, a, assign, split, expense, state, edits } = await setup(t);
  const { root, member } = await split();
  const ordinary = await expense(10);
  const batch = () => assignTransactionAccounts(db, settings, [assign(ordinary), assign(root), assign(member)]);
  sql.exec(
    "CREATE TRIGGER fail_share BEFORE UPDATE ON money_transactions WHEN NEW.iou_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'write failed'); END",
  );
  await assert.rejects(batch, /write failed/);
  for (const id of [ordinary, root, member]) {
    assert.equal(state(id)?.account_id, null);
    assert.equal(edits(id), 0);
  }
  sql.exec("DROP TRIGGER fail_share");
  const result = await batch();
  assert.deepEqual(
    result.updated.map((row) => row.id),
    [ordinary, root],
  );
  assert.equal(result.errors[0]?.id, member);
  assert.equal(state(member)?.account_id, a.id);
  assert.equal(edits(member), 0);
});

test("a legacy unassigned transfer uses the guarded edit path without overwriting a newer source", async (t) => {
  const { db, settings, sql, api, rpc, a, b, assign, beforeWrite, state, edits } = await setup(t);
  const c = await saveAccount(db, settings, { name: "Third", type: "bank" });
  const { transaction } = await logTransaction(db, settings, {
    kind: "transfer",
    account: a.id,
    to_account: b.id,
    amount: 15,
  });
  const id = transaction.id;
  sql.prepare("UPDATE money_transactions SET account_id = NULL WHERE id = ?").run(id);
  beforeWrite(async () => {
    await api("PATCH", `transactions/${id}`, { account: c.id });
  });
  const result = await rpc("assign_transaction_accounts", { assignments: [assign(id)] });
  assert.deepEqual(result.updated, []);
  assert.equal(result.errors[0].id, id);
  assert.equal(state(id)?.account_id, c.id);
  assert.equal(edits(id), 1);
});
