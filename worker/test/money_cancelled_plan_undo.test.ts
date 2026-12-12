import assert from "node:assert/strict";
import { test } from "node:test";
import type { Stmt } from "../src/db.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

for (const [cancel, retained, status] of [
  ["before", 0, "cancelled"],
  ["before", 2500, "cancelled"],
  ["during", 2500, "cancelled"],
  ["never", 0, "planned"],
  ["never", 2500, "partial"],
] as const) {
  test(`plan undo with cancellation ${cancel} and ${retained} retained leaves the plan ${status}`, async (t) => {
    const { db, sql } = workspace();
    const { api, rest } = await moneyWorker(t, db, sql);
    const { planned } = await api("POST", "planned", { title: "Bike service", amount: 100 });
    const path = `planned/${planned.id}`;
    if (retained) await api("POST", `${path}/pay`, { amount: 25, partial: true, op_id: "deposit" });
    const payment = await api("POST", `${path}/pay`, { amount: 30, partial: true, op_id: "installment" });
    assert.equal(payment.planned.status, "partial");
    if (cancel === "before") await api("DELETE", path);
    if (cancel === "during") {
      // Commit cancellation after undo's reads, just before the guarded write.
      const tx = db.tx.bind(db);
      const barrier = t.mock.method(
        db,
        "tx",
        async (writes: readonly Stmt[], guard?: Stmt, mode?: "write" | "read") => {
          if (guard && writes.some((s) => s.sql.includes("UPDATE money_transactions SET deleted_at"))) {
            barrier.mock.restore();
            await api("DELETE", path);
          }
          return tx(writes, guard, mode);
        },
      );
    }

    const undo = `transactions/${payment.transaction_id}`;
    const result = await api("DELETE", undo);
    assert.deepEqual(result.reversed, [`planned expense ${planned.id}`]);
    const readPlan = () =>
      sql
        .prepare("SELECT status, paid_minor, actual_minor, revision FROM money_planned_expenses WHERE id=?")
        .get(planned.id);
    const after = readPlan();
    assert.equal(after?.status, status);
    assert.equal(after.paid_minor, retained);
    assert.equal(after.actual_minor, retained || null);
    assert.equal(after.revision, payment.planned.revision + (cancel === "never" ? 1 : 2));

    assert.equal((await rest("DELETE", undo)).status, 404);
    assert.deepEqual(readPlan(), after);
    assert.equal(
      sql
        .prepare(
          "SELECT count(*) n FROM money_audit_log WHERE entity_type='transaction' AND entity_id=? AND action='delete'",
        )
        .get(payment.transaction_id)?.n,
      1,
    );
    if (cancel !== "never") assert.equal((await rest("POST", `${path}/pay`, { op_id: "new-payment" })).status, 409);
  });
}
