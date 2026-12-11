import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { MoneyAccountView } from "../../shared/types.ts";
import type { Db, Row, Stmt } from "../src/db.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

function businessRows(sql: DatabaseSync) {
  return [
    ...["money_transactions", "money_audit_log"].map((table) =>
      sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ),
    sql.prepare("SELECT * FROM money_meta WHERE key NOT LIKE 'seq:%' ORDER BY key").all(),
  ];
}

const ledgerWrite = (writes: readonly Stmt[]) =>
  writes.some(
    (s) =>
      s.sql.includes("INSERT INTO money_transactions") ||
      (s.sql.includes("INSERT INTO money_meta") && String(s.args?.[1]).startsWith("reconcile:")),
  );

// Pause before the financial transaction acquires the write lock. The second real request
// commits first; the interrupted client then has to contend with the new state.
async function overlap<A, B>(t: TestContext, db: Db, first: () => Promise<A>, second: () => Promise<B>) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const tx = db.tx.bind(db);
  let held = false;
  const hook = t.mock.method(db, "tx", async (writes: readonly Stmt[], guard?: Stmt) => {
    if (!held && ledgerWrite(writes)) {
      held = true;
      reached.resolve();
      await release.promise;
    }
    return tx(writes, guard);
  });
  try {
    const pending = first();
    await Promise.race([reached.promise, pending.then(() => assert.fail("write transaction was not reached"))]);
    const winner = await second();
    release.resolve();
    return [await pending, winner] as const;
  } finally {
    release.resolve();
    hook.mock.restore();
  }
}

test("REST/MCP account lists and summary liquid totals see both transfer legs and count the fee only once", async (t) => {
  const { db, sql } = workspace();
  let writeAfterLedgerRead: (() => Promise<void>) | undefined;
  const afterLedgerRead = async (stmts: readonly Stmt[]) => {
    if (!writeAfterLedgerRead || !stmts.some((s) => /SUM\(/i.test(s.sql) && s.sql.includes("money_transactions")))
      return;
    const commit = writeAfterLedgerRead;
    writeAfterLedgerRead = undefined;
    await commit();
  };
  // A snapshot is indivisible; let the transfer commit before its captured result reaches
  // the client. Keep the inter-statement probe below for paths using independent SELECTs.
  const tx = db.tx.bind(db);
  t.mock.method(db, "tx", async (stmts: readonly Stmt[], guard?: Stmt, mode?: "read" | "write") => {
    const rows = await tx(stmts, guard, mode);
    if (mode === "read") await afterLedgerRead(stmts);
    return rows;
  });
  const many = db.many.bind(db);
  t.mock.method(db, "many", async (stmts: readonly Stmt[]) => {
    const rows: Row[][] = [];
    for (const stmt of stmts) {
      rows.push(...(await many([stmt])));
      // Model ordinary independent execute steps in an HTTP pipeline: a different
      // client may commit after this statement, but never partway through its SELECT.
      await afterLedgerRead([stmt]);
    }
    return rows;
  });
  const { api, rpc } = await moneyWorker(t, db, sql);
  const bank = (await api("POST", "accounts", { name: "Current", type: "bank", opening_balance: 100 })).account;
  const cash = (await api("POST", "accounts", { name: "Pocket", type: "cash", opening_balance: 50 })).account;
  const { goal } = await api("POST", "goals", { name: "Holiday", target: 100 });
  await api("POST", `goals/${goal.id}/contribute`, { amount: 3, account: bank.id });
  const { transaction } = await rpc("log_transaction", { kind: "expense", account: bank.id, amount: 8 });
  await api("DELETE", `transactions/${transaction.id}`); // A soft-deleted posting no longer counts.
  let balances: [number, number] = [10000, 5000];
  for (const read of [
    () => api("GET", "accounts"),
    () => rpc("list_accounts", {}),
    () => api("GET", "summary"),
    () => rpc("get_money_summary", {}),
  ]) {
    for (const fee of [0, 13]) {
      writeAfterLedgerRead = async () => {
        await rpc("log_transaction", {
          kind: "transfer",
          account: bank.id,
          to_account: cash.id,
          amount_minor: 100,
          fee_minor: fee,
        });
      };
      const before = balances;
      balances = [before[0] - 100 - fee, before[1] + 100];
      const result = await read();
      assert.equal(writeAfterLedgerRead, undefined);
      const projected = result.accounts.map((a: MoneyAccountView) => a.balance_minor);
      assert.ok(
        [before, balances].some((b) => b.every((n, i) => projected[i] === n)),
        JSON.stringify({ before, projected, balances }),
      );
      assert.equal(result.accounts[0].earmarked_minor, 300);
      assert.equal(result.accounts[0].available_minor, projected[0] - 300);
      if (result.locations) assert.equal(result.locations.liquid_minor, projected[0] + projected[1]);
      assert.deepEqual(
        (await api("GET", "accounts")).accounts.map((a: MoneyAccountView) => a.balance_minor),
        balances,
      );
    }
  }
});

test("overlapping same-target reconciliations post one signed change; keyed replays return the original receipt", async (t) => {
  const { db, sql } = workspace();
  const { api, rpc, mcp } = await moneyWorker(t, db, sql);
  const { account } = await api("POST", "accounts", {
    name: "Club wallet",
    aliases: ["wallet one"],
    type: "cash",
    opening_balance: 100,
  });
  const path = `accounts/${account.id}/reconcile`;
  const tools = (await mcp("tools/list", {})).tools;
  assert.equal(
    tools.find((it: { name: string }) => it.name === "reconcile_account").inputSchema.properties.op_id.type,
    "string",
  );
  const [slow, fast] = await overlap(
    t,
    db,
    () => api("POST", path, { actual_balance: 110 }),
    () => rpc("reconcile_account", { account: "wallet one", actual_balance: 110 }),
  );
  assert.equal(fast.delta_minor, 1000);
  assert.equal(slow.delta_minor, 0);
  assert.equal(slow.adjustment, null);
  assert.equal(slow.account.balance_minor, 11000);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_transactions").get()?.n, 1);

  const args = { actual_balance: -5, op_id: "evening wallet count" };
  const [retry, original] = await overlap(
    t,
    db,
    () => api("POST", path, args),
    () => rpc("reconcile_account", { account: "wallet one", ...args }),
  );
  assert.deepEqual(retry, original);
  assert.equal(original.delta_minor, -11500);
  assert.equal(original.adjustment.amount_minor, -11500);
  assert.equal(original.account.balance_minor, -500);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_transactions").get()?.n, 2);
  const unchanged = { actual_balance: -5, op_id: "counted again" };
  const noop = await api("POST", path, unchanged);
  assert.equal(noop.adjustment, null);
  await rpc("log_transaction", { kind: "income", account: account.id, amount: 20 });
  const done = businessRows(sql);
  const paidReplay = await api("POST", path, args);
  assert.equal(paidReplay.adjustment.id, original.adjustment.id);
  assert.equal(paidReplay.delta_minor, -11500);
  assert.equal(paidReplay.account.balance_minor, 1500);
  const noopReplay = await rpc("reconcile_account", { account: "wallet one", ...unchanged });
  assert.equal(noopReplay.delta_minor, 0);
  assert.equal(noopReplay.adjustment, null);
  assert.equal(noopReplay.account.balance_minor, 1500);
  assert.deepEqual(businessRows(sql), done);
});

test("competing counts, expenses, incoming and outgoing transfers, opening edits and archive invalidate stale writes", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, rpc } = await moneyWorker(t, db, sql);
  const { account: bank } = await api("POST", "accounts", { name: "Club account", type: "bank", opening_balance: 100 });
  const { account: cash } = await api("POST", "accounts", { name: "Pocket", type: "cash", opening_balance: 25 });
  const path = `accounts/${bank.id}/reconcile`;
  const ledger = (args: object) => rpc("log_transaction", args);
  let expected = 10000;
  for (const [change, delta] of [
    [() => rpc("reconcile_account", { account: bank.id, actual_balance: 104 }), 400],
    [() => ledger({ kind: "expense", account: bank.id, amount_minor: 50 }), -50],
    [() => ledger({ kind: "transfer", account: cash.id, to_account: bank.id, amount_minor: 80, fee_minor: 2 }), 80],
    [() => ledger({ kind: "transfer", account: bank.id, to_account: cash.id, amount_minor: 30, fee_minor: 7 }), -37],
    [() => api("PATCH", `accounts/${bank.id}`, { opening_balance: 105 }), 500],
  ] as const) {
    const [slow] = await overlap(t, db, () => rest("POST", path, { actual_balance: 120, op_id: "club count" }), change);
    assert.equal(slow.status, 409);
    assert.equal((await slow.json()).error, "balance_changed");
    expected += delta;
    assert.equal((await api("GET", "accounts")).accounts[0].balance_minor, expected);
  }
  const { delta_minor } = await api("POST", path, { actual_balance: 120, op_id: "club count" });
  assert.equal(delta_minor, 12000 - expected); // A rejected write did not consume its key.
  const [archived] = await overlap(
    t,
    db,
    () => rest("POST", path, { actual_balance: 130 }),
    () => api("DELETE", `accounts/${bank.id}`),
  );
  assert.equal(archived.status, 409);
  const done = businessRows(sql);
  assert.equal((await rest("POST", path, { actual_balance: 130 })).status, 404);
  assert.equal(
    (await rpc("reconcile_account", { account: bank.id, actual_balance: 120, op_id: "club count" })).account.archived,
    true,
  );
  assert.deepEqual(businessRows(sql), done);
});

test("adjustment, audit and key commit together; response loss or later undo never creates another adjustment", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, rpc } = await moneyWorker(t, db, sql);
  t.mock.method(console, "error", () => {});
  const { account } = await api("POST", "accounts", { name: "Wallet", type: "cash" });
  const path = `accounts/${account.id}/reconcile`;
  const args = { actual_balance: 12, op_id: "afternoon count" };
  const before = businessRows(sql);
  for (const cut of [
    "INSERT ON money_transactions",
    "INSERT ON money_audit_log",
    "INSERT ON money_meta WHEN NEW.key NOT LIKE 'seq:%'",
  ]) {
    sql.exec(`CREATE TEMP TRIGGER fixture_cut AFTER ${cut} BEGIN SELECT RAISE(ABORT,'fixture interruption'); END`);
    try {
      assert.equal((await rest("POST", path, args)).status, 500);
      assert.deepEqual(businessRows(sql), before);
    } finally {
      sql.exec("DROP TRIGGER fixture_cut");
    }
  }
  const tx = db.tx.bind(db);
  const lost = t.mock.method(db, "tx", async (writes: readonly Stmt[], guard?: Stmt) => {
    const result = await tx(writes, guard);
    if (ledgerWrite(writes)) throw Error("fixture: acknowledgment unavailable after commit");
    return result;
  });
  try {
    assert.equal((await rest("POST", path, args)).status, 500);
  } finally {
    lost.mock.restore();
  }
  const committed = businessRows(sql);
  assert.equal(committed[0]?.length, 1);
  const replay = await rpc("reconcile_account", { account: account.id, ...args });
  assert.equal(replay.adjustment.id, committed[0]?.[0]?.id);
  assert.equal(replay.account.balance_minor, 1200);
  assert.deepEqual(businessRows(sql), committed);
  await api("DELETE", `transactions/${replay.adjustment.id}`);
  const undone = businessRows(sql);
  assert.equal((await rest("POST", path, args)).status, 409);
  assert.equal((await api("GET", "accounts")).accounts[0].balance_minor, 0);
  assert.deepEqual(businessRows(sql), undone);
});

test("offsetting activity across a rejected claim is still a definite conflict, not a lost response", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, rpc } = await moneyWorker(t, db, sql);
  const { account } = await api("POST", "accounts", { name: "Transit wallet", type: "cash", opening_balance: 40 });
  const path = `accounts/${account.id}/reconcile`;
  const args = { actual_balance: 45, op_id: "commute count" };
  const tx = db.tx.bind(db);
  let injected = false;
  const around = t.mock.method(db, "tx", async (writes: readonly Stmt[], guard?: Stmt) => {
    if (!injected && ledgerWrite(writes)) {
      injected = true;
      await rpc("log_transaction", { kind: "income", account: account.id, amount: 6 });
      const outcome = await tx(writes, guard);
      await rpc("log_transaction", { kind: "expense", account: account.id, amount: 6 });
      return outcome;
    }
    return tx(writes, guard);
  });
  try {
    const response = await rest("POST", path, args);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, "balance_changed");
  } finally {
    around.mock.restore();
  }
  assert.equal(injected, true);
  assert.equal((await api("GET", "accounts")).accounts[0].balance_minor, 4000);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_transactions WHERE kind='adjustment'").get()?.n, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_audit_log WHERE entity_type='transaction'").get()?.n, 2);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_meta WHERE key NOT LIKE 'seq:%'").get()?.n, 0);
  assert.equal((await api("POST", path, args)).delta_minor, 500);
});
