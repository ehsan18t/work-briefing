import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Stmt } from "../src/db.ts";
import { snoozeBill } from "../src/money_plan.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function setup(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2039-12-01T12:00:00Z") });
  const { api, rpc, rest } = await moneyWorker(t, db, sql);
  const create = async (fields = {}): Promise<string> =>
    (
      await api("POST", "bills", {
        name: "Electricity",
        amount_kind: "variable",
        amount_minor: 500,
        next_due_date: "2040-01-31",
        soft_days_before: 5,
        ...fields,
      })
    ).bill.id;
  const read = (id: string) => sql.prepare("SELECT * FROM money_bills WHERE id = ?").get(id);
  const schedule = (id: string) => [read(id)?.next_due_date, read(id)?.next_soft_due_date];
  const pay = async (id: string, amount_minor = 700, op_id?: string): Promise<string> =>
    (await rpc("pay_bill", { id, amount_minor, op_id })).transaction_id;
  const undo = (id: string) => api("DELETE", `transactions/${id}`);
  const edit = (id: string, patch: object) => api("PATCH", `bills/${id}`, patch);
  const snooze = (id: string) => snoozeBill(db, settings, id, 2);
  return { db, sql, api, rest, create, read, schedule, pay, undo, edit, snooze };
}

test("same-second leap month payments unwind in insertion order across later undo timestamps", async (t) => {
  const { create, read, schedule, pay, undo, edit, snooze } = await setup(t);
  for (const [amount_kind, status] of [
    ["fixed", "active"],
    ["variable", "trial"],
  ]) {
    const id = await create({ amount_kind, status });
    await snooze(id);
    assert.deepEqual(schedule(id), ["2040-01-31", "2040-01-28"]);
    const first = await pay(id);
    const second = await pay(id, 800);
    const third = await pay(id, 900);
    assert.deepEqual(schedule(id), ["2040-04-30", "2040-04-25"]);
    t.mock.timers.tick(60_000);
    await undo(third);
    assert.deepEqual(schedule(id), ["2040-03-31", "2040-03-26"]);
    assert.equal(read(id)?.last_paid_amount_minor, 800);
    assert.equal(read(id)?.prev_paid_amount_minor, 700);
    await edit(id, { notes: "Not a schedule change" });
    await undo(second);
    assert.deepEqual(schedule(id), ["2040-02-29", "2040-02-24"]);
    assert.equal(read(id)?.expected_amount_minor, amount_kind === "fixed" ? 500 : 700);
    await undo(first);
    assert.deepEqual(schedule(id), ["2040-01-31", "2040-01-28"]);
    assert.equal(read(id)?.expected_amount_minor, 500);
    assert.equal(read(id)?.status, status);
    assert.equal(read(id)?.notes, "Not a schedule change");
  }
});

test("off-anchor hard dates survive estimate-only changes without undoing the manual estimate", async (t) => {
  const { create, read, schedule, pay, edit, undo } = await setup(t);
  const id = await create({ next_due_date: "2040-01-19", due_day: 31, soft_days_before: null });
  const one = await pay(id);
  const two = await pay(id, 900);
  await edit(id, { amount_minor: 1200 });
  await undo(two);
  await undo(one);
  assert.deepEqual(schedule(id), ["2040-01-19", null]);
  assert.equal(read(id)?.expected_amount_minor, 1200);
});

test("manual schedule decisions break the chain even when changed back in the same second", async (t) => {
  const { api, create, schedule, pay, undo, edit, snooze } = await setup(t);
  for (const change of ["date", "skip", "snooze", "cycle", "soft", "reactivate", "digest"]) {
    const id = await create(change === "digest" ? { next_due_date: "2039-01-31" } : {});
    const first = await pay(id);
    if (change === "date") {
      await edit(id, { next_due_date: "2041-07-01" });
      await edit(id, { next_due_date: "2040-02-29", due_day: 31 });
    } else if (change === "skip") await api("POST", `bills/${id}/pay`, { skip: true });
    else if (change === "cycle") {
      await edit(id, { cycle: "weekly" });
      await edit(id, { cycle: "monthly" });
    } else if (change === "soft") {
      await edit(id, { soft_days_before: 3 });
      await edit(id, { soft_days_before: 5 });
    } else if (change === "reactivate") {
      await edit(id, { status: "paused" });
      await edit(id, { status: "active" });
    } else await snooze(id);
    const manual = schedule(id);
    const second = await pay(id, 800);
    await undo(second);
    assert.deepEqual(schedule(id), manual, change);
    await undo(first);
    assert.deepEqual(schedule(id), manual, change);
  }
});

test("paused and cancelled bills never reopen or rewind; variable estimates still unwind", async (t) => {
  const { create, read, schedule, pay, undo, edit } = await setup(t);
  for (const status of ["paused", "cancelled"]) {
    const id = await create({ soft_days_before: null });
    const first = await pay(id);
    const second = await pay(id, 800);
    await edit(id, { status });
    await undo(second);
    await undo(first);
    assert.deepEqual(schedule(id), ["2040-03-31", null]);
    assert.equal(read(id)?.status, status);
    assert.equal(read(id)?.expected_amount_minor, 500);
  }
});

test("nonlatest undo leaves the schedule alone and older undos cannot cross a gap or legacy receipt", async (t) => {
  const { sql, create, schedule, pay, undo } = await setup(t);
  for (const gap of ["nonlatest", "missing", "malformed", "misbound", "legacy"]) {
    const id = await create();
    const first = await pay(id);
    const middle = await pay(id, 800);
    const last = await pay(id, 900);
    const key = `bill-schedule:${middle}`;
    if (gap === "nonlatest") await undo(middle);
    else if (gap === "malformed") sql.prepare("UPDATE money_meta SET value = 'bad' WHERE key = ?").run(key);
    else if (gap === "misbound")
      sql
        .prepare("UPDATE money_meta SET value = (SELECT value FROM money_meta WHERE key = ?) WHERE key = ?")
        .run(`bill-schedule:${first}`, key);
    else sql.prepare("DELETE FROM money_meta WHERE key = ?").run(key);
    assert.deepEqual(schedule(id), ["2040-04-30", "2040-04-25"]);
    await undo(last);
    assert.deepEqual(schedule(id), ["2040-03-31", "2040-03-26"]);
    if (gap === "legacy") sql.prepare("DELETE FROM money_meta WHERE key = ?").run(`bill-head:${id}`);
    if (gap !== "nonlatest") await undo(middle);
    await undo(first);
    assert.deepEqual(schedule(id), ["2040-03-31", "2040-03-26"], gap);
  }
});

test("a concurrent schedule marker change prevents stale undo and rolls back all effects", async (t) => {
  const { db, sql, create, schedule, pay, rest } = await setup(t);
  const id = await create();
  const first = await pay(id);
  const tx = db.tx.bind(db);
  t.mock.method(db, "tx", async (stmts: readonly Stmt[], guard?: Stmt) => {
    if (stmts.some((s) => s.sql.includes("UPDATE money_transactions SET deleted_at"))) {
      sql.prepare("DELETE FROM money_meta WHERE key = ?").run(`bill-schedule:${first}`);
    }
    return tx(stmts, guard);
  });
  const response = await rest("DELETE", `transactions/${first}`);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "bill_changed");
  assert.deepEqual(schedule(id), ["2040-02-29", "2040-02-24"]);
  assert.equal(sql.prepare("SELECT deleted_at FROM money_transactions WHERE id = ?").get(first)?.deleted_at, null);
});

test("schedule captures, manual invalidation and pops share the savings payment rollback boundary", async (t) => {
  const { api, sql, create, schedule, pay, undo, rest } = await setup(t);
  const { account: bank } = await api("POST", "accounts", { name: "Checking", type: "bank", opening_balance: 200 });
  const { account: savings } = await api("POST", "accounts", { name: "Reserve", type: "savings" });
  await api("POST", "goals", { name: "Rainy day", target: 300, linked_account: savings.id });
  const id = await create({ account_id: bank.id, pay_to_account_id: savings.id, soft_days_before: null });
  const snapshot = () =>
    [
      "money_transactions",
      "money_domain_receipts",
      "money_savings_contributions",
      "money_audit_log",
      "money_bills",
      "money_meta",
    ].map((table) =>
      sql
        .prepare(`SELECT * FROM ${table} ${table === "money_meta" ? "WHERE key LIKE 'bill-%'" : ""} ORDER BY rowid`)
        .all(),
    );
  t.mock.method(console, "error", () => {});
  const first = await pay(id);
  const before = snapshot();
  sql.exec(`CREATE TEMP TRIGGER stop_head AFTER UPDATE ON money_meta WHEN NEW.key GLOB 'bill-head:*'
   BEGIN SELECT RAISE(ABORT, 'stop head'); END`);
  assert.equal((await rest("POST", `bills/${id}/pay`, { amount_minor: 800 })).status, 500);
  assert.deepEqual(snapshot(), before);
  assert.equal((await rest("PATCH", `bills/${id}`, { cycle: "weekly" })).status, 500);
  assert.deepEqual(snapshot(), before);
  assert.equal((await rest("DELETE", `transactions/${first}`)).status, 500);
  assert.deepEqual(snapshot(), before);
  sql.exec("DROP TRIGGER stop_head");
  const second = await pay(id, 800, "saved-second");
  const committed = snapshot();
  assert.equal(await pay(id, 800, "saved-second"), second);
  assert.deepEqual(snapshot(), committed);
  await undo(second);
  await undo(first);
  assert.deepEqual(schedule(id), ["2040-01-31", null]);
  assert.equal((await api("GET", "goals")).goals[0].saved_minor, 0);
});
