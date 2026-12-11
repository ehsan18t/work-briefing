import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { type Db, DbError, type Stmt } from "../src/db.ts";
import { executeMoneyIntent } from "../src/money_telegram.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

const linked = { create_task: true, create_reminder_at: "2040-03-05 16:30" };
const complete = "complete_planned_expense";

// Hold one normal request after validation, before its financial transaction.
async function overlap<A, B>(t: TestContext, db: Db, first: () => Promise<A>, second: () => Promise<B>) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const tx = db.tx.bind(db);
  let held = false;
  const barrier = t.mock.method(db, "tx", async (writes: readonly Stmt[], guard?: Stmt) => {
    if (!held && writes.some((s) => s.sql.includes("UPDATE money_planned_expenses"))) {
      held = true;
      reached.resolve();
      await release.promise;
    }
    return tx(writes, guard);
  });
  try {
    const pending = first();
    await Promise.race([reached.promise, pending.then(() => assert.fail("first request never reached its claim"))]);
    const winner = await second();
    release.resolve();
    return [await pending, winner] as const;
  } finally {
    release.resolve();
    barrier.mock.restore();
  }
}

test("a planned payment and all linked records roll back on each interrupted write; a lost acknowledgment is replayable", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, rpc, mcp } = await moneyWorker(t, db, sql);
  assert.equal(
    (await mcp("tools/list", {})).tools.find((x: { name: string }) => x.name === complete).inputSchema.properties.op_id
      .type,
    "string",
  );
  const { account } = await api("POST", "accounts", { name: "Checking", type: "bank", opening_balance: 200 });
  const { planned, task_id, reminder_id } = await rpc("plan_expense", {
    title: "Bike service",
    amount: 100,
    account: account.id,
    ...linked,
  });
  const path = `planned/${planned.id}/pay`;
  const pay = { amount: 35, partial: true, op_id: "bike-first" };
  const installment = await api("POST", path, pay);
  assert.equal(installment.planned.paid_minor, 3500);
  assert.equal(installment.closed_task_id, null);
  const snapshot = () =>
    [
      "money_planned_expenses",
      "money_transactions",
      "money_domain_receipts",
      "money_audit_log",
      "tasks",
      "task_history",
      "reminders",
    ].map((table) => sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  const final = { op_id: "bike-final" };
  t.mock.method(console, "error", () => {});
  for (const after of [
    "INSERT ON money_transactions",
    "INSERT ON money_audit_log WHEN NEW.entity_type = 'transaction'",
    "UPDATE ON money_planned_expenses",
    "INSERT ON money_domain_receipts WHEN NEW.operation = 'plan_payment'",
    "UPDATE ON tasks",
    "INSERT ON task_history",
    "UPDATE ON reminders",
    "INSERT ON money_audit_log WHEN NEW.entity_type = 'planned_expense'",
  ]) {
    sql.exec(`CREATE TEMP TRIGGER fixture_stop AFTER ${after} BEGIN SELECT RAISE(ABORT, 'fixture interrupted'); END`);
    try {
      assert.equal((await rest("POST", path, final)).status, 500, after);
      assert.deepEqual(snapshot(), before, after);
    } finally {
      sql.exec("DROP TRIGGER fixture_stop");
    }
  }
  const tx = db.tx.bind(db);
  const lost = t.mock.method(db, "tx", async (changes: readonly Stmt[], guard?: Stmt) => {
    const rows = await tx(changes, guard);
    if (changes.some((s) => s.sql.includes("INSERT INTO money_transactions")))
      throw new DbError("fixture: response lost");
    return rows;
  });
  assert.equal((await rest("POST", path, final)).status, 500);
  lost.mock.restore();
  const committed = snapshot();
  const replay = await rpc(complete, { id: planned.id, ...final });
  assert.deepEqual(snapshot(), committed);
  assert.equal(replay.planned.status, "paid");
  assert.equal(replay.planned.revision, planned.revision + 2);
  assert.equal(replay.planned.actual_minor, 10000);
  assert.equal(replay.variance_minor, 0);
  assert.equal(replay.closed_task_id, null);
  const transactions = sql
    .prepare("SELECT id, amount_minor FROM money_transactions WHERE planned_expense_id=? ORDER BY id")
    .all(planned.id);
  assert.deepEqual(
    transactions.map((x) => [x.id, x.amount_minor]),
    [
      [installment.transaction_id, 3500],
      [replay.transaction_id, 6500],
    ],
  );
  const proofs = sql
    .prepare(
      "SELECT tx_id,amount_minor FROM money_domain_receipts WHERE operation='plan_payment' AND target_id=? ORDER BY tx_id",
    )
    .all(planned.id);
  assert.deepEqual(
    proofs.map((x) => [x.tx_id, x.amount_minor]),
    [
      [installment.transaction_id, 3500],
      [replay.transaction_id, 6500],
    ],
  );
  assert.equal((await api("GET", "accounts")).accounts[0].balance_minor, 10000);
  const task = sql.prepare("SELECT status,revision FROM tasks WHERE id=?").get(task_id);
  assert.equal(task?.status, "completed");
  assert.ok(sql.prepare("SELECT done_at FROM reminders WHERE id=?").get(reminder_id)?.done_at);
  assert.equal(
    sql.prepare("SELECT COUNT(*) n FROM task_history WHERE task_id=? AND action='complete'").get(task_id)?.n,
    1,
  );
  await rpc("reopen_task", { id: task_id, revision: task?.revision });
  const afterReopen = snapshot();
  assert.equal((await api("POST", path, final)).closed_task_id, null);
  assert.equal((await api("POST", path, pay)).planned.paid_minor, 10000);
  assert.deepEqual(snapshot(), afterReopen, "neither payment replay re-closes the link");
});

test("competing explicit installments accumulate once per key; a stale final, edited terms, cancellation, or generic edit cannot overwrite the winner", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, rpc } = await moneyWorker(t, db, sql);
  const make = async (title: string) => (await api("POST", "planned", { title, amount: 100, ...linked })).planned;
  const count = (id: string) =>
    sql.prepare("SELECT count(*) n FROM money_transactions WHERE planned_expense_id=?").get(id)?.n;
  for (const shared of [false, true]) {
    const p = await make(shared ? "Shared" : "Independent");
    const path = `planned/${p.id}/pay`;
    const [last, first] = await overlap(
      t,
      db,
      () => api("POST", path, { amount: 35, partial: true, op_id: `slow-${p.id}` }),
      () =>
        rpc(complete, {
          id: p.id,
          amount: shared ? 35 : 65,
          partial: true,
          op_id: (shared ? "slow-" : "fast-") + p.id,
        }),
    );
    assert.equal(last.planned.paid_minor, shared ? 3500 : 10000);
    assert.equal(last.planned.status, shared ? "partial" : "paid");
    assert.equal(last.transaction_id === first.transaction_id, shared);
    assert.equal(count(p.id), shared ? 1 : 2);
    assert.equal(last.closed_task_id, shared ? null : p.task_id);
    const before = sql.prepare("SELECT count(*) n FROM money_audit_log").get()?.n;
    assert.equal(
      (await api("POST", path, { amount: 35, partial: true, op_id: `slow-${p.id}` })).planned.revision,
      last.planned.revision,
    );
    assert.equal(
      (await api("POST", path, { amount: shared ? 35 : 65, partial: true, op_id: (shared ? "slow-" : "fast-") + p.id }))
        .planned.revision,
      last.planned.revision,
    );
    assert.equal(sql.prepare("SELECT count(*) n FROM money_audit_log").get()?.n, before);
  }
  for (const op of ["final", "edit", "cancel", "terms", "partial-over"] as const) {
    const p = await make(op);
    const path = `planned/${p.id}`;
    const [stale] = await overlap(
      t,
      db,
      () => {
        if (op === "edit") return rest("PATCH", path, { notes: "later" });
        if (op === "cancel") return rest("DELETE", path);
        return rest("POST", `${path}/pay`, op === "final" ? {} : { amount: 40, partial: true });
      },
      () =>
        op === "terms"
          ? api("PATCH", path, { amount: 95 })
          : rpc(complete, {
              id: p.id,
              amount: op === "partial-over" ? 70 : 50,
              partial: op === "final" || op === "partial-over",
            }),
    );
    assert.equal(stale.status, 409, op);
    assert.equal((await stale.json()).error, "plan_changed", op);
    const r = sql.prepare("SELECT * FROM money_planned_expenses WHERE id=?").get(p.id);
    assert.equal(r?.revision, p.revision + 1);
    assert.equal(r?.notes, "");
    assert.equal(count(p.id), op === "terms" ? 0 : 1);
  }
});

test("generic edits cannot close or reopen plans; descriptive updates, final actuals and cancel still work", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, rpc } = await moneyWorker(t, db, sql);
  const { planned, task_id, reminder_id } = await api("POST", "planned", { title: "Footwear", amount: 90, ...linked });
  const path = `planned/${planned.id}`;
  assert.equal((await rest("PATCH", path, { status: "cancelled", title: "not changed" })).status, 422);
  const edited = await api("PATCH", path, { notes: "work", amount: 100 });
  assert.equal(edited.planned.status, "planned");
  const partial = await rpc(complete, { id: planned.id, amount: 40, partial: true });
  for (const amount of [40, 35]) {
    assert.equal((await rest("PATCH", path, { amount })).status, 422);
    const current = sql.prepare("SELECT * FROM money_planned_expenses WHERE id=?").get(planned.id);
    assert.equal(current?.estimated_minor, 10000);
    assert.equal(current?.revision, partial.planned.revision);
  }
  assert.equal((await rest("POST", `${path}/pay`, { amount: 0 })).status, 422);
  const result = await api("POST", `${path}/pay`, { amount: 45 });
  assert.equal(result.variance_minor, -1500);
  assert.equal(result.planned.status, "paid");
  assert.equal(result.closed_task_id, task_id);
  assert.ok(sql.prepare("SELECT done_at FROM reminders WHERE id=?").get(reminder_id)?.done_at);
  assert.equal((await rest("PATCH", path, { status: "planned" })).status, 422);
  assert.equal((await rest("DELETE", path)).status, 409);
  const other = await api("POST", "planned", { title: "Cancelled order", amount: 25, ...linked });
  await rpc(complete, { id: other.planned.id, cancel: true });
  assert.equal((await rest("PATCH", `planned/${other.planned.id}`, { status: "partial" })).status, 422);
  assert.equal((await rest("POST", `planned/${other.planned.id}/pay`, {})).status, 409);
  assert.equal(sql.prepare("SELECT status FROM tasks WHERE id=?").get(other.task_id)?.status, "cancelled");
  assert.ok(sql.prepare("SELECT done_at FROM reminders WHERE id=?").get(other.reminder_id)?.done_at);
});

test("a historical covered partial finalizes without money or a false Undo, even after a lost answer or later real Undo", async (t) => {
  const { db, sql, settings } = workspace();
  const { api, rest, rpc } = await moneyWorker(t, db, sql);
  const p = await api("POST", "planned", { title: "Previously covered", amount: 100, ...linked });
  const path = `planned/${p.planned.id}/pay`;
  const installment = await api("POST", path, { amount: 35, partial: true, op_id: "existing-installment" });
  // Historical data as formerly permitted by an ordinary estimate edit (no fabricated receipt).
  sql
    .prepare("UPDATE money_planned_expenses SET estimated_minor=3000, revision=revision+1 WHERE id=?")
    .run(p.planned.id);
  for (const args of [{ amount: 0 }, { amount: 1 }, { partial: true }]) {
    assert.ok(!(await rest("POST", path, args)).ok);
  }
  const snapshot = () =>
    [
      "money_transactions",
      "money_domain_receipts",
      "money_planned_expenses",
      "tasks",
      "reminders",
      "task_history",
      "money_audit_log",
      "money_meta",
    ].map((k) => sql.prepare(`SELECT * FROM ${k} ORDER BY rowid`).all());
  const before = snapshot();
  t.mock.method(console, "error", () => {});
  sql.exec(
    "CREATE TEMP TRIGGER fixture_stop AFTER INSERT ON money_meta BEGIN SELECT RAISE(ABORT,'fixture interrupted'); END",
  );
  assert.equal((await rest("POST", path, { op_id: "covered-final" })).status, 500);
  assert.deepEqual(snapshot(), before);
  sql.exec("DROP TRIGGER fixture_stop");
  const [replay, finish] = await overlap(
    t,
    db,
    () => api("POST", path, { op_id: "covered-final" }),
    () => rpc(complete, { id: p.planned.id, op_id: "covered-final" }),
  );
  for (const r of [finish, replay]) {
    assert.equal(r.transaction_id, null);
    assert.equal(r.planned.status, "paid");
    assert.equal(r.planned.actual_minor, 3500);
    assert.match(r.message, /No additional payment/);
  }
  assert.equal(finish.closed_task_id, p.task_id);
  assert.equal(replay.closed_task_id, null);
  assert.equal(sql.prepare("SELECT count(*) n FROM money_transactions").get()?.n, 1);
  assert.equal(sql.prepare("SELECT count(*) n FROM money_domain_receipts").get()?.n, 1);
  assert.equal(sql.prepare("SELECT count(*) n FROM money_audit_log WHERE action='finalize_covered'").get()?.n, 1);
  const done = snapshot();
  const chat = await executeMoneyIntent(
    db,
    settings,
    { action: "money_pay_planned", id: p.planned.id, op_id: "covered-final" },
    false,
  );
  assert.match(chat.html, /no additional payment/i);
  assert.equal(chat.buttons, undefined);
  assert.deepEqual(snapshot(), done);
  await rpc("delete_transaction", { id: installment.transaction_id, confirm: true });
  const reopened = snapshot();
  const afterUndo = await api("POST", path, { op_id: "covered-final" });
  assert.equal(afterUndo.transaction_id, null);
  assert.equal(afterUndo.planned.paid_minor, 0);
  assert.deepEqual(snapshot(), reopened);
});

test("long and installment titles keep the official plan title, ledger identity and a well-formed bounded merchant", async (t) => {
  const { db, sql } = workspace();
  const { api, rpc } = await moneyWorker(t, db, sql);
  const long = `${"a".repeat(118)}🚲${"z".repeat(20)}`;
  assert.equal(long.length, 140);
  for (const emi of [1, 2]) {
    const r = await rpc("plan_expense", { title: long, amount: 100, emi_months: emi });
    for (const plan of r.emi_created ?? [r.planned]) {
      const paid = await api("POST", `planned/${plan.id}/pay`, {});
      const tx = sql
        .prepare("SELECT merchant,planned_expense_id FROM money_transactions WHERE id=?")
        .get(paid.transaction_id);
      assert.equal(tx?.planned_expense_id, plan.id);
      assert.equal(paid.planned.title, plan.title);
      const label = String(tx?.merchant);
      assert.ok(label.length <= 120 && label.isWellFormed());
      assert.ok(label.includes("…"));
      if (emi === 2) assert.ok(label.endsWith(` (${plan.emi_index}/2)`));
    }
  }
});

test("settling a plan respects linked task edits, preserves recurrence semantics and never rolls the next occurrence on replay", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, rpc } = await moneyWorker(t, db, sql);
  const { planned, task_id } = await api("POST", "planned", {
    title: "Seasonal repair",
    amount: 40,
    due_date: "2040-02-01",
    ...linked,
  });
  const task = sql.prepare("SELECT revision FROM tasks WHERE id=?").get(task_id);
  const path = `planned/${planned.id}/pay`;
  const [stale] = await overlap(
    t,
    db,
    () => rest("POST", path, { op_id: "seasonal" }),
    () => rpc("edit_task", { id: task_id, revision: task?.revision, repeat_rule: "weekly", notes: "- [x] Inspect" }),
  );
  assert.equal(stale.status, 409);
  assert.equal(sql.prepare("SELECT count(*) n FROM money_transactions").get()?.n, 0);
  const fresh = await api("POST", path, { op_id: "seasonal" });
  assert.equal(fresh.closed_task_id, null);
  assert.equal(fresh.planned.status, "paid");
  const get = () => sql.prepare("SELECT status,revision,due_date,notes FROM tasks WHERE id=?").get(task_id);
  const advanced = get();
  assert.equal(advanced?.status, "open");
  assert.equal(advanced?.due_date, "2040-02-08");
  assert.match(String(advanced?.notes), /\[ \]/);
  const replay = await rpc(complete, { id: planned.id, op_id: "seasonal" });
  assert.equal(replay.transaction_id, fresh.transaction_id);
  assert.deepEqual(get(), advanced);
});
