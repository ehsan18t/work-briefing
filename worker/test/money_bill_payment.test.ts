import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { type Db, DbError, type Stmt } from "../src/db.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

const originalDue = "2040-01-31";
const nextDue = "2040-02-29";
const followsDue = "2040-03-31";

test("bill payment rolls back at every compound write and recovers a lost acknowledgment with the original dated key", async (t) => {
  const { db, sql } = workspace();
  const { rest, api, mcp, rpc } = await moneyWorker(t, db, sql);
  const payTool = (await mcp("tools/list", {})).tools.find((tool: { name: string }) => tool.name === "pay_bill");
  assert.equal(payTool.inputSchema.properties.expected_due_date.type, "string");
  assert.equal(payTool.inputSchema.properties.op_id.type, "string");
  const { account: cash } = await api("POST", "accounts", { name: "Checking", type: "bank", opening_balance: 200 });
  const { account: savings } = await api("POST", "accounts", { name: "Reserve", type: "savings" });
  const { goal } = await api("POST", "goals", { name: "Rainy day", target: 300, linked_account: savings.id });
  const { bill } = await api("POST", "bills", {
    name: "Variable deposit",
    amount_kind: "variable",
    account_id: cash.id,
    pay_to_account_id: savings.id,
    next_due_date: "2039-12-31",
    soft_days_before: 5,
  });
  const path = `bills/${bill.id}/pay`;
  assert.equal((await rest("POST", path, { amount: 40, expected_due_date: "2040-02-31" })).status, 422);
  const first = await api("POST", path, { amount: 40, expected_due_date: "2039-12-31" });
  assert.equal(first.bill.next_due_date, originalDue);

  const snapshot = () =>
    [
      "money_bills",
      "money_transactions",
      "money_domain_receipts",
      "money_savings_contributions",
      "money_audit_log",
    ].map((table) => sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  const payment = { amount: 50, expected_due_date: originalDue, op_id: "fixture-monthly-deposit" };
  // Real SQLite statement failures inside the financial transaction, not between helper calls.
  const afterWrites = [
    "INSERT ON money_transactions",
    "INSERT ON money_savings_contributions",
    "INSERT ON money_domain_receipts WHEN NEW.operation = 'savings_transfer'",
    "INSERT ON money_audit_log WHEN NEW.entity_type = 'transaction'",
    "UPDATE ON money_bills",
    "INSERT ON money_domain_receipts WHEN NEW.operation = 'bill_payment'",
    "INSERT ON money_audit_log WHEN NEW.entity_type = 'bill' AND NEW.action = 'pay'",
  ];
  t.mock.method(console, "error", () => {}); // Expected injected internal failures from the Worker.
  for (const write of afterWrites) {
    sql.exec(`CREATE TEMP TRIGGER fixture_stop AFTER ${write} BEGIN SELECT RAISE(ABORT, 'fixture interrupted'); END`);
    try {
      assert.equal((await rest("POST", path, payment)).status, 500, write);
      assert.deepEqual(snapshot(), before, `no partial effect after ${write}`);
    } finally {
      sql.exec("DROP TRIGGER fixture_stop");
    }
  }
  const tx = db.tx.bind(db);
  const lost = t.mock.method(db, "tx", async (stmts: readonly Stmt[], guard?: Stmt) => {
    const applied = await tx(stmts, guard);
    if (stmts.some((s) => s.sql.includes("INSERT INTO money_transactions")))
      throw new DbError("fixture: response lost");
    return applied;
  });
  assert.equal((await rest("POST", path, payment)).status, 500);
  lost.mock.restore();
  const committed = snapshot();
  const second = await rpc("pay_bill", { id: bill.id, ...payment });
  assert.deepEqual(snapshot(), committed, "dated retry returns the completed payment without another write");
  assert.notEqual(second.transaction_id, first.transaction_id);
  assert.equal(second.bill.next_due_date, nextDue);
  assert.equal(second.bill.next_soft_due_date, "2040-02-24");
  assert.equal(second.bill.revision, bill.revision + 2);
  assert.equal(second.bill.expected_amount_minor, 5000);
  assert.equal(second.bill.last_paid_amount_minor, 5000);
  assert.equal(second.bill.price_jump_pct, 25);
  const ledger = sql.prepare("SELECT * FROM money_transactions WHERE op_id = ?").get(payment.op_id);
  assert.equal(ledger?.id, second.transaction_id);
  assert.deepEqual(
    [ledger?.kind, ledger?.account_id, ledger?.to_account_id, ledger?.goal_id, ledger?.amount_minor],
    ["transfer", cash.id, savings.id, goal.id, 5000],
  );
  const sc = sql.prepare("SELECT id FROM money_savings_contributions WHERE tx_id = ?").get(second.transaction_id);
  assert.ok(sc);
  assert.deepEqual(
    sql
      .prepare(
        "SELECT operation, target_id, detail_id, amount_minor FROM money_domain_receipts WHERE tx_id = ? ORDER BY operation",
      )
      .all(second.transaction_id)
      .map((r) => [r.operation, r.target_id, r.detail_id, r.amount_minor]),
    [
      ["bill_payment", bill.id, null, 5000],
      ["savings_transfer", goal.id, sc.id, 5000],
    ],
  );
  assert.equal((await api("GET", "goals")).goals[0].saved_minor, 9000);
  assert.deepEqual(
    (await api("GET", "accounts")).accounts.map((a: { balance_minor: number }) => a.balance_minor),
    [11000, 9000],
  );
  assert.equal((await api("POST", path, payment)).transaction_id, second.transaction_id);
  assert.equal((await api("POST", path, { expected_due_date: originalDue })).already_handled, true);
  assert.deepEqual(snapshot(), committed);
  await rpc("delete_transaction", { id: second.transaction_id, confirm: true });
  assert.equal((await api("GET", "goals")).goals[0].saved_minor, 4000);
  const undone = (await api("GET", "bills")).bills[0];
  assert.equal(undone.next_due_date, originalDue);
  assert.equal(undone.expected_amount_minor, 4000);
});

// Hold the first claimant after its read/validation, then commit the competing request normally.
async function overlap<A, B>(t: TestContext, db: Db, slow: () => Promise<A>, fast: () => Promise<B>) {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const tx = db.tx.bind(db);
  let waited = false;
  const barrier = t.mock.method(db, "tx", async (stmts: readonly Stmt[], guard?: Stmt) => {
    if (!waited && stmts.some((s) => s.sql.includes("UPDATE money_bills"))) {
      waited = true;
      arrived.resolve();
      await release.promise;
    }
    return tx(stmts, guard);
  });
  try {
    const pending = slow();
    await Promise.race([arrived.promise, pending.then(() => assert.fail("first request never claimed a bill"))]);
    const winner = await fast();
    release.resolve();
    return [await pending, winner] as const;
  } finally {
    release.resolve();
    barrier.mock.restore();
  }
}

test("REST and MCP claims for the same bill occurrence serialize, including a concurrent retry and pay versus skip", async (t) => {
  const { db, sql } = workspace();
  const { rest, api, rpc } = await moneyWorker(t, db, sql);
  async function bill(name: string) {
    return (await api("POST", "bills", { name, amount: 20, next_due_date: originalDue, soft_days_before: 5 })).bill;
  }
  const payments = (id: string) =>
    sql.prepare("SELECT COUNT(*) AS n FROM money_transactions WHERE bill_id = ?").get(id)?.n;
  for (const sameKey of [false, true]) {
    const b = await bill(sameKey ? "Shared request" : "Distinct requests");
    const path = `bills/${b.id}/pay`;
    const [slow, won] = await overlap(
      t,
      db,
      () => rest("POST", path, { op_id: `${b.id}-slow` }),
      () => rpc("pay_bill", { id: b.id, op_id: sameKey ? `${b.id}-slow` : `${b.id}-fast` }),
    );
    if (sameKey) {
      assert.equal(slow.status, 200);
      const replay = await slow.json();
      assert.equal(replay.transaction_id, won.transaction_id);
      assert.equal(replay.bill.next_due_date, nextDue);
    } else {
      assert.equal(slow.status, 409);
      assert.equal((await slow.json()).error, "bill_changed");
    }
    assert.equal(won.bill.revision, b.revision + 1);
    assert.equal(won.bill.next_due_date, nextDue);
    assert.equal(payments(b.id), 1);
    const fresh = await api("POST", path, {}); // A new undated, unkeyed instruction targets the new occurrence.
    assert.equal(fresh.bill.next_due_date, followsDue);
    assert.equal(payments(b.id), 2);
  }
  for (const skipWins of [true, false]) {
    const b = await bill(skipWins ? "Skip first" : "Pay first");
    const [slow, won] = await overlap(
      t,
      db,
      () => api("POST", `bills/${b.id}/pay`, { expected_due_date: originalDue, skip: !skipWins }),
      () => rpc("pay_bill", { id: b.id, expected_due_date: originalDue, skip: skipWins }),
    );
    assert.equal(slow.already_handled, true);
    assert.equal(slow.transaction_id, null);
    assert.equal(won.transaction_id === null, skipWins);
    assert.equal(slow.bill.revision, b.revision + 1);
    assert.equal(slow.bill.next_due_date, nextDue);
    assert.equal(slow.bill.next_soft_due_date, "2040-02-24");
    assert.equal(payments(b.id), skipWins ? 0 : 1);
    assert.equal(
      sql.prepare("SELECT action FROM money_audit_log WHERE entity_id = ? ORDER BY id DESC").get(b.id)?.action,
      skipWins ? "skip" : "pay",
    );
  }
});

test("a stale bill edit or snooze cannot restore a paid due date; a fresh edit still works", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2039-12-01T12:00:00Z"));
  const { db, sql } = workspace();
  const { rest, api, rpc } = await moneyWorker(t, db, sql);
  for (const edit of [true, false]) {
    const { bill } = await api("POST", "bills", {
      name: edit ? "Edited bill" : "Snoozed bill",
      amount: 20,
      next_due_date: originalDue,
    });
    const path = `bills/${bill.id}`;
    const change = () =>
      edit ? rest("PATCH", path, { notes: "New details" }) : rest("POST", `${path}/snooze`, { days: 2 });
    const [late] = await overlap(t, db, change, () => rpc("pay_bill", { id: bill.id, expected_due_date: originalDue }));
    assert.equal(late.status, 409);
    assert.equal((await late.json()).error, "bill_changed");
    const current = (await api("GET", "bills")).bills.find((b: { id: string }) => b.id === bill.id);
    assert.equal(current.next_due_date, nextDue);
    assert.equal(current.revision, bill.revision + 1);
    assert.equal(current.notes, "");
    const fresh = await change();
    assert.equal(fresh.status, 200);
    assert.equal((await fresh.json()).bill.next_due_date, nextDue);
  }
  const { bill } = await api("POST", "bills", { name: "Updated rate", amount: 20, next_due_date: originalDue });
  const path = `bills/${bill.id}`;
  const [stale] = await overlap(
    t,
    db,
    () => rest("POST", `${path}/pay`, { expected_due_date: originalDue }),
    () => api("PATCH", path, { amount: 30 }),
  );
  assert.equal(stale.status, 409, "same due date but revised terms require a fresh claim");
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_transactions WHERE bill_id = ?").get(bill.id)?.n, 0);
  const paid = await rpc("pay_bill", { id: bill.id, expected_due_date: originalDue });
  assert.equal(paid.bill.last_paid_amount_minor, 3000);
});

test("bill transfer claims the selected active accounts and goal, including a change from no linked goal", async (t) => {
  const { db, sql } = workspace();
  const { rest, api, rpc } = await moneyWorker(t, db, sql);
  const { account: bank } = await api("POST", "accounts", { name: "Current", type: "bank", opening_balance: 200 });
  const { account: savings } = await api("POST", "accounts", { name: "Reserve", type: "savings" });
  const { bill } = await api("POST", "bills", {
    name: "Savings installment",
    amount: 10,
    account: bank.id,
    pay_to_account: savings.id,
    next_due_date: originalDue,
  });
  const pay = () => rest("POST", `bills/${bill.id}/pay`, { expected_due_date: originalDue });
  const [staleWithoutGoal, { goal }] = await overlap(t, db, pay, () =>
    api("POST", "goals", {
      name: "Holiday",
      target: 100,
      linked_account: savings.id,
    }),
  );
  assert.equal(staleWithoutGoal.status, 409);
  const [staleWithGoal] = await overlap(t, db, pay, () => api("PATCH", `goals/${goal.id}`, { status: "archived" }));
  assert.equal(staleWithGoal.status, 409);
  const [staleEndpoint] = await overlap(t, db, pay, () => api("DELETE", `accounts/${bank.id}`));
  assert.equal(staleEndpoint.status, 409);
  // The user's changes above persist; not one rejected request created any financial effects.
  for (const table of ["money_transactions", "money_savings_contributions", "money_domain_receipts"]) {
    assert.equal(sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, 0);
  }
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_audit_log WHERE action = 'pay'").get()?.n, 0);
  assert.equal((await api("GET", "bills")).bills[0].revision, bill.revision);
  await api("PATCH", `accounts/${bank.id}`, { archived: false });
  const result = await rpc("pay_bill", { id: bill.id, expected_due_date: originalDue });
  assert.equal(result.bill.next_due_date, nextDue);
  assert.equal(
    (await api("GET", "accounts")).accounts.find((a: { id: string }) => a.id === savings.id).balance_minor,
    1000,
  );
  assert.equal(
    sql.prepare("SELECT goal_id FROM money_transactions WHERE id = ?").get(result.transaction_id)?.goal_id,
    null,
  );
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_savings_contributions").get()?.n, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_domain_receipts").get()?.n, 1);
});
