import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Stmt } from "../src/db.ts";
import { archiveAccount, saveAccount } from "../src/money.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function setup(t: TestContext) {
  const { db, sql, settings } = workspace();
  const { rest, rpc } = await moneyWorker(t, db, sql);
  const { id } = await saveAccount(db, settings, { name: "Wallet", type: "cash", opening_balance_minor: 1000 });
  const row = () => sql.prepare("SELECT * FROM money_accounts WHERE id = ?").get(id);
  const audits = () =>
    sql.prepare("SELECT actor, action FROM money_audit_log WHERE entity_id = ? AND action != 'create'").all(id);
  function beforeUpdate(winner: () => Promise<unknown>) {
    const tx = db.tx.bind(db);
    const barrier = t.mock.method(db, "tx", async (stmts: readonly Stmt[], guard?: Stmt, mode?: "write" | "read") => {
      if (stmts.some((s) => s.sql.includes("UPDATE money_accounts"))) {
        barrier.mock.restore();
        await winner();
      }
      return tx(stmts, guard, mode);
    });
  }
  const patch = (data: object) => rest("PATCH", `accounts/${id}`, data);
  return { db, sql, settings, rpc, id, row, audits, beforeUpdate, patch };
}

const rename = { name: "Purse" };
const balance = { opening_balance_minor: 2000 };
for (const [first, stale] of [
  [balance, rename],
  [rename, balance],
] as const) {
  test(`a stale account patch cannot overwrite a concurrent ${Object.keys(first)[0]} change`, async (t) => {
    const { rpc, id, row, audits, beforeUpdate, patch } = await setup(t);
    beforeUpdate(() => rpc("save_account", { id, ...first }));
    const response = await patch(stale);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, "conflict");
    assert.equal(row()?.name, first === rename ? "Purse" : "Wallet");
    assert.equal(row()?.opening_balance_minor, first === balance ? 2000 : 1000);
    assert.equal(row()?.revision, 2);
    assert.equal(audits().length, 1);
    assert.equal(audits()[0]?.actor, "mcp");

    const retry = await patch(stale);
    assert.equal(retry.status, 200);
    const { account } = await retry.json();
    assert.equal(account.name, "Purse");
    assert.equal(account.balance_minor, 2000);
    assert.equal(account.revision, 3);
    assert.equal(audits().length, 2);
  });
}

test("a stale rename cannot restore an archived account", async (t) => {
  const { db, id, row, audits, beforeUpdate, patch } = await setup(t);
  beforeUpdate(() => archiveAccount(db, id, true));
  assert.equal((await patch(rename)).status, 409);
  assert.equal(row()?.archived, 1);
  assert.equal(row()?.name, "Wallet");
  assert.deepEqual(
    audits().map((a) => a.action),
    ["archive"],
  );
});

test("an audit failure rolls back the whole account edit", async (t) => {
  const { db, sql, settings, id, row, audits } = await setup(t);
  const before = row();
  sql.exec(
    "CREATE TEMP TRIGGER stop_edit AFTER INSERT ON money_audit_log BEGIN SELECT RAISE(ABORT, 'audit failed'); END",
  );
  await assert.rejects(saveAccount(db, settings, { id, ...rename }), /audit failed/);
  assert.deepEqual(row(), before);
  assert.equal(audits().length, 0);
});
