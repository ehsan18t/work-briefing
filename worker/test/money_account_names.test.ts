import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Stmt } from "../src/db.ts";
import { archiveAccount, saveAccount } from "../src/money.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function setup(t: TestContext) {
  const { db, sql, settings } = workspace();
  const { rest, api, rpc, mcp } = await moneyWorker(t, db, sql);
  const create = (name: string) => saveAccount(db, settings, { name, type: "cash" });
  const snapshot = () => ({
    rows: sql.prepare("SELECT * FROM money_accounts ORDER BY id").all(),
    audit: sql.prepare("SELECT * FROM money_audit_log ORDER BY id").all(),
  });
  function beforeWrite(winner: () => Promise<unknown>) {
    const tx = db.tx.bind(db);
    const hook = t.mock.method(db, "tx", async (stmts: readonly Stmt[], guard?: Stmt, mode?: "write" | "read") => {
      if (stmts.some((s) => /(?:UPDATE|INSERT INTO) money_accounts/.test(s.sql))) {
        hook.mock.restore();
        await winner();
      }
      return tx(stmts, guard, mode);
    });
  }
  return { db, sql, settings, rest, api, rpc, mcp, create, snapshot, beforeWrite };
}

test("active names reject Unicode and whitespace duplicates via REST and MCP but allow the same account", async (t) => {
  const { rest, api, rpc, mcp, snapshot } = await setup(t);
  const { account } = await api("POST", "accounts", { name: " Épargne ", type: "bank" });
  const { account: other } = await rpc("save_account", { name: "Cash", type: "cash" });
  const before = snapshot();
  for (const args of [
    { name: "éPARGNE", type: "cash" },
    { name: " épargne ", id: other.id },
  ]) {
    const response = await rest(args.id ? "PATCH" : "POST", args.id ? `accounts/${args.id}` : "accounts", args);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, "duplicate");
    const result = await mcp("tools/call", { name: "save_account", arguments: args });
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).error, "duplicate");
  }
  assert.deepEqual(snapshot(), before);
  const renamed = await rpc("save_account", { id: account.id, name: "éPARGNE" });
  assert.equal(renamed.account.id, account.id);
  assert.equal(renamed.account.revision, 2);
});

test("a reused archived name cannot be restored through any account writer", async (t) => {
  const { db, create, api, rest, mcp, snapshot } = await setup(t);
  const { id } = await create("Wallet");
  await api("DELETE", `accounts/${id}`);
  const current = await create("WALLET");
  const before = snapshot();
  assert.equal((await rest("PATCH", `accounts/${id}`, { archived: false })).status, 409);
  assert.equal((await mcp("tools/call", { name: "save_account", arguments: { id, archived: false } })).isError, true);
  await assert.rejects(archiveAccount(db, id, false), { status: 409, code: "duplicate" });
  assert.deepEqual(snapshot(), before);
  await archiveAccount(db, current.id, true);
  assert.equal((await archiveAccount(db, id, false)).archived, false);
  assert.equal(snapshot().audit.at(-1)?.action, "unarchive");
});

for (const action of ["create", "rename", "restore"]) {
  test(`a competing write cannot take the same name during ${action}`, async (t) => {
    const { db, settings, create, beforeWrite, snapshot } = await setup(t);
    const { id } = await create(action === "restore" ? "Épargne" : "First");
    if (action === "restore") await archiveAccount(db, id, true);
    const other = await create("Other");
    let afterWinner: ReturnType<typeof snapshot> | undefined;
    beforeWrite(async () => {
      if (action === "rename") await create("épargne");
      else await saveAccount(db, settings, { id: other.id, name: "épargne" });
      afterWinner = snapshot();
    });
    const loser =
      action === "create"
        ? create("Épargne")
        : action === "rename"
          ? saveAccount(db, settings, { id, name: "Épargne" })
          : archiveAccount(db, id, false);
    await assert.rejects(loser, { status: 409 });
    assert.ok(afterWinner);
    assert.deepEqual(snapshot(), afterWinner);
  });
}

test("account insert and restore both roll back if the audit fails", async (t) => {
  const { db, sql, create, snapshot } = await setup(t);
  const { id } = await create("First");
  await archiveAccount(db, id, true);
  const before = snapshot();
  sql.exec(
    "CREATE TEMP TRIGGER stop_account AFTER INSERT ON money_audit_log BEGIN SELECT RAISE(ABORT, 'audit failed'); END",
  );
  await assert.rejects(create("Other"), /audit failed/);
  await assert.rejects(archiveAccount(db, id, false), /audit failed/);
  assert.deepEqual(snapshot(), before);
});
