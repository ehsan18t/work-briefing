import assert from "node:assert/strict";
import { test } from "node:test";
import type { Stmt } from "../src/db.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

for (const [label, final, undoFinal, retained, status] of [
  ["exact", { amount: 100 }, false, 10000, "paid"],
  ["over", { amount: 120 }, false, 12000, "paid"],
  ["funded installment", { amount: 100, partial: true }, false, 10000, "paid"],
  ["exact sum", { amount: 70, partial: true }, false, 7000, "partial"],
  ["automatic remainder", {}, false, 7000, "partial"],
  ["keep short final", { amount: 60 }, false, 6000, "paid"],
  ["remove short final", { amount: 60 }, true, 3000, "partial"],
] as const) {
  test(`plan payment undo: ${label}`, async (t) => {
    const { db, sql } = workspace();
    const { api, rest, rpc } = await moneyWorker(t, db, sql);
    const { planned, task_id, reminder_id } = await api("POST", "planned", {
      title: "Service",
      amount: 100,
      create_task: true,
      create_reminder_at: "2040-03-05 16:30",
    });
    const path = `planned/${planned.id}/pay`;
    const first = await api("POST", path, { amount: 30, partial: true, op_id: "first" });
    const last = await rpc("complete_planned_expense", { id: planned.id, ...final, op_id: "last" });
    assert.equal(last.planned.status, "paid");
    const short = last.planned.paid_minor < 10000;
    const markers = sql.prepare("SELECT key, value FROM money_meta WHERE key LIKE 'plan-short-final:%'").all();
    assert.deepEqual(
      markers.map((m) => [m.key, m.value]),
      short ? [[`plan-short-final:${last.transaction_id}`, planned.id]] : [],
    );

    const removed = undoFinal ? last : first;
    const kept = undoFinal ? first : last;
    await rpc("delete_transaction", { id: removed.transaction_id, confirm: true });
    const replay = await api("POST", path, { op_id: undoFinal ? "first" : "last" });
    assert.equal(replay.transaction_id, kept.transaction_id);
    assert.equal(replay.planned.status, status);
    assert.equal(replay.planned.paid_minor, retained);
    assert.equal(replay.planned.actual_minor, retained);
    assert.equal(replay.planned.revision, last.planned.revision + 1);
    assert.equal((await rest("POST", path, { op_id: undoFinal ? "last" : "first" })).status, 409);
    if (status === "paid") assert.equal((await rest("POST", path, { op_id: "extra" })).status, 409);
    await api("DELETE", `transactions/${kept.transaction_id}`);
    const row = sql.prepare("SELECT * FROM money_planned_expenses WHERE id=?").get(planned.id);
    assert.equal(row?.status, "planned");
    assert.equal(row.paid_minor, 0);
    assert.equal(row.actual_minor, null);
    assert.equal(
      sql.prepare("SELECT count(*) n FROM task_history WHERE task_id=? AND action='complete'").get(task_id)?.n,
      1,
    );
    assert.ok(sql.prepare("SELECT done_at FROM reminders WHERE id=?").get(reminder_id)?.done_at);
  });
}

test("undo sees a short final committed after the undo read; an interrupted marker write rolls back payment", async (t) => {
  const { db, sql } = workspace();
  const { api, rest } = await moneyWorker(t, db, sql);
  const { planned } = await api("POST", "planned", { title: "Service", amount: 100 });
  const path = `planned/${planned.id}/pay`;
  const first = await api("POST", path, { amount: 30, partial: true });
  const final = { amount: 60, op_id: "later" };
  t.mock.method(console, "error", () => {});
  sql.exec(`CREATE TEMP TRIGGER stop_marker AFTER INSERT ON money_meta WHEN NEW.key LIKE 'plan-short-final:%'
    BEGIN SELECT RAISE(ABORT, 'fixture interrupted'); END`);
  assert.equal((await rest("POST", path, final)).status, 500);
  sql.exec("DROP TRIGGER stop_marker");
  assert.equal(sql.prepare("SELECT count(*) n FROM money_transactions").get()?.n, 1);
  assert.equal(sql.prepare("SELECT count(*) n FROM money_domain_receipts").get()?.n, 1);
  assert.equal(sql.prepare("SELECT revision FROM money_planned_expenses").get()?.revision, first.planned.revision);

  const tx = db.tx.bind(db);
  const barrier = t.mock.method(db, "tx", async (writes: readonly Stmt[], guard?: Stmt, mode?: "write" | "read") => {
    if (guard && writes.some((s) => s.sql.includes("UPDATE money_transactions SET deleted_at"))) {
      barrier.mock.restore();
      await api("POST", path, final);
    }
    return tx(writes, guard, mode);
  });
  await api("DELETE", `transactions/${first.transaction_id}`);
  const replay = await api("POST", path, final);
  assert.equal(replay.planned.status, "paid");
  assert.equal(replay.planned.paid_minor, 6000);
});

for (const evidence of ["legacy", "wrong plan", "missing receipt"] as const) {
  test(`undo cannot infer a short final from incomplete evidence: ${evidence}`, async (t) => {
    const { db, sql } = workspace();
    const { api } = await moneyWorker(t, db, sql);
    const { planned } = await api("POST", "planned", { title: "Service", amount: 100 });
    const path = `planned/${planned.id}/pay`;
    const first = await api("POST", path, { amount: 30, partial: true });
    const last = await api("POST", path, { amount: 60 });
    const key = `plan-short-final:${last.transaction_id}`;
    if (evidence === "legacy") sql.prepare("DELETE FROM money_meta WHERE key=?").run(key);
    if (evidence === "wrong plan") sql.prepare("UPDATE money_meta SET value='other' WHERE key=?").run(key);
    if (evidence === "missing receipt")
      sql.prepare("DELETE FROM money_domain_receipts WHERE tx_id=?").run(last.transaction_id);
    await api("DELETE", `transactions/${first.transaction_id}`);
    assert.equal(sql.prepare("SELECT status FROM money_planned_expenses").get()?.status, "partial");
  });
}
