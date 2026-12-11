import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { type Db, DbError, type Stmt } from "../src/db.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

// Exclude the independent monotonic ID sequence: an interrupted write may leave a harmless gap.
function records(sql: DatabaseSync) {
  return [
    ...["money_savings_contributions", "money_transactions", "money_domain_receipts", "money_audit_log"].map((table) =>
      sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ),
    sql.prepare("SELECT * FROM money_meta WHERE key NOT LIKE 'seq:%' ORDER BY key").all(),
  ];
}

const writesContribution = (writes: readonly Stmt[]) =>
  writes.some((s) => s.sql.includes("INSERT INTO money_savings_contributions"));

async function overlap<A, B>(t: TestContext, db: Db, first: () => Promise<A>, second: () => Promise<B>) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const tx = db.tx.bind(db);
  let held = false;
  const pause = t.mock.method(db, "tx", async (writes: readonly Stmt[], guard?: Stmt) => {
    if (!held && writesContribution(writes)) {
      held = true;
      reached.resolve();
      await release.promise;
    }
    return tx(writes, guard);
  });
  try {
    const pending = first();
    await Promise.race([reached.promise, pending.then(() => assert.fail("contribution transaction was not reached"))]);
    const winner = await second();
    release.resolve();
    return [await pending, winner] as const;
  } finally {
    release.resolve();
    pause.mock.restore();
  }
}

test("REST and MCP share signed cashless receipts; concurrent keyed additions and exact withdrawals post only once", async (t) => {
  const { db, sql } = workspace();
  const { api, rpc, mcp } = await moneyWorker(t, db, sql);
  const tools = (await mcp("tools/list", {})).tools;
  assert.equal(
    tools.find((it: { name: string }) => it.name === "contribute_savings").inputSchema.properties.op_id.type,
    "string",
  );
  const { account } = await api("POST", "accounts", { name: "Checking", type: "bank", opening_balance: 10 });
  for (const accountId of [account.id, null]) {
    const { goal } = await api("POST", "goals", { name: `Trip ${accountId}`, target: 1000, opening_saved: 20 });
    const path = `goals/${goal.id}/contribute`;
    for (const amount of [60, -60, 60]) {
      const n = Number(sql.prepare("SELECT COUNT(*) AS n FROM money_savings_contributions").get()?.n);
      const args = { amount, ...(accountId ? { account: accountId } : {}), op_id: `contribution ${n}` };
      const [rest, mcp] = await overlap(
        t,
        db,
        () => api("POST", path, args),
        () => rpc("contribute_savings", { goal: goal.name, ...args }),
      );
      assert.deepEqual(rest, mcp);
      assert.equal(rest.transaction_id, null);
      assert.equal(rest.goal.saved_minor, amount > 0 ? 8000 : 2000);
      const proof = sql
        .prepare("SELECT id,goal_id,kind,amount_minor,tx_id,account_id FROM money_savings_contributions WHERE id=?")
        .get(rest.contribution_id);
      assert.deepEqual(
        [proof?.goal_id, proof?.kind, proof?.amount_minor, proof?.tx_id, proof?.account_id],
        [goal.id, "earmark", amount * 100, null, accountId],
      );
      const done = records(sql);
      assert.equal(done[0]?.length, n + 1);
      assert.equal(done[1]?.length, 0);
      assert.equal(done[2]?.length, 0);
      assert.equal((await api("POST", path, args)).contribution_id, rest.contribution_id);
      assert.deepEqual(records(sql), done);
    }
  }
  const wallet = (await api("GET", "accounts")).accounts[0];
  assert.equal(wallet.balance_minor, 1000);
  assert.equal(wallet.earmarked_minor, 6000); // Existing policy: positive earmarks do not debit or cap cash.
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_audit_log WHERE action='earmark'").get()?.n, 6);
});

test("simultaneous independent withdrawals respect the selected account or general pool, including exact fits", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, rpc } = await moneyWorker(t, db, sql);
  const { account } = await api("POST", "accounts", { name: "Wallet", type: "cash" });
  for (const bucket of [account.id, null]) {
    for (const fits of [true, false]) {
      const { goal } = await api("POST", "goals", {
        name: `Holiday ${bucket} ${fits}`,
        target: 5000,
        opening_saved: 1000,
      });
      const path = `goals/${goal.id}/contribute`;
      const selected = bucket ? { account: bucket } : {};
      const opposite = bucket ? {} : { account: account.id };
      await api("POST", path, { amount: 100, ...selected });
      await api("POST", path, { amount: 500, ...opposite });
      const slow = { amount: fits ? -40 : -41, ...selected, op_id: `slow ${goal.id}` };
      const fast = { amount: -60, ...selected, op_id: `fast ${goal.id}` };
      const [response, winner] = await overlap(
        t,
        db,
        () => rest("POST", path, slow),
        () => rpc("contribute_savings", { goal: goal.id, ...fast }),
      );
      assert.equal(response.status, fits ? 200 : 422);
      if (fits) assert.notEqual((await response.json()).contribution_id, winner.contribution_id);
      else assert.equal((await response.json()).error, "insufficient_earmark");
      const total = sql.prepare(
        "SELECT SUM(amount_minor) AS n FROM money_savings_contributions WHERE goal_id=? AND account_id IS ?",
      );
      assert.equal(total.get(goal.id, bucket)?.n, fits ? 0 : 4000);
      assert.equal(total.get(goal.id, bucket ? null : account.id)?.n, 50000);
      const audit = sql
        .prepare("SELECT COUNT(*) AS n FROM money_audit_log WHERE entity_id=? AND action='earmark'")
        .get(goal.id);
      assert.equal(audit?.n, fits ? 4 : 3);
      if (!fits) {
        await api("POST", path, { amount: 1, ...selected });
        assert.equal((await api("POST", path, slow)).goal.contributed_minor, 50000); // A rejected key wasn't consumed.
      }
    }
  }
  const { goal } = await api("POST", "goals", { name: "Both pockets", target: 1000 });
  const path = `goals/${goal.id}/contribute`;
  await api("POST", path, { amount: 10, account: account.id });
  await api("POST", path, { amount: 20 });
  await overlap(
    t,
    db,
    () => api("POST", path, { amount: -10, account: account.id }),
    () => rpc("contribute_savings", { goal: goal.name, amount: -20 }),
  );
  assert.equal(
    sql.prepare("SELECT SUM(amount_minor) AS total FROM money_savings_contributions WHERE goal_id=?").get(goal.id)
      ?.total,
    0,
  );
  assert.equal((await rest("POST", path, { amount: -1 })).status, 422); // Cannot borrow from other goals using the pool.
});

test("interrupted writes leave no business rows; a lost acknowledgement replays after exact depletion", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, rpc } = await moneyWorker(t, db, sql);
  t.mock.method(console, "error", () => {});
  const { goal } = await api("POST", "goals", { name: "Workshop", target: 1000 });
  const path = `goals/${goal.id}/contribute`;
  for (const amount of [55, -55]) {
    const args = { amount, op_id: `workshop ${amount}` };
    const before = records(sql);
    for (const cut of [
      "INSERT ON money_savings_contributions",
      "INSERT ON money_audit_log WHEN NEW.action='earmark'",
      "INSERT ON money_meta WHEN NEW.key NOT LIKE 'seq:%'",
    ]) {
      sql.exec(`CREATE TEMP TRIGGER fixture_cut AFTER ${cut} BEGIN SELECT RAISE(ABORT,'fixture interruption'); END`);
      try {
        assert.equal((await rest("POST", path, args)).status, 500, cut);
        assert.deepEqual(records(sql), before, cut);
      } finally {
        sql.exec("DROP TRIGGER fixture_cut");
      }
    }
    const tx = db.tx.bind(db);
    const unavailable = t.mock.method(db, "tx", async (writes: readonly Stmt[], guard?: Stmt) => {
      if (writesContribution(writes)) throw new DbError("fixture: could not evaluate guard", true);
      return tx(writes, guard);
    });
    try {
      assert.equal((await rest("POST", path, args)).status, 500); // An eligible write is not a business shortfall.
      assert.deepEqual(records(sql), before);
    } finally {
      unavailable.mock.restore();
    }
    const lost = t.mock.method(db, "tx", async (writes: readonly Stmt[], guard?: Stmt) => {
      const result = await tx(writes, guard);
      if (writesContribution(writes)) throw new DbError("fixture: committed response lost");
      return result;
    });
    try {
      assert.equal((await rest("POST", path, args)).status, 500);
    } finally {
      lost.mock.restore();
    }
    const committed = records(sql);
    const original = sql
      .prepare("SELECT id FROM money_savings_contributions WHERE goal_id=? AND amount_minor=?")
      .get(goal.id, amount * 100);
    assert.ok(original);
    assert.equal((await rpc("contribute_savings", { goal: goal.id, ...args })).contribution_id, original.id);
    assert.deepEqual(records(sql), committed);
  }
});

test("new contributions honor current goal/account eligibility; an archived original is still a readable receipt", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, rpc } = await moneyWorker(t, db, sql);
  const { account } = await api("POST", "accounts", { name: "Pocket", type: "mfs" });
  const { goal } = await api("POST", "goals", { name: "Piano", target: 1000 });
  const path = `goals/${goal.id}/contribute`;
  const args = { account: account.id, amount: 30, op_id: "Piano fund" };
  const original = await api("POST", path, args);
  for (const changes of [{ archived: true }, { type: "savings" }]) {
    const [late] = await overlap(
      t,
      db,
      () => rest("POST", path, { account: account.id, amount: 5 }),
      () => api("PATCH", `accounts/${account.id}`, changes),
    );
    assert.equal(late.status, 409);
    assert.equal((await rest("POST", path, { account: account.id, amount: 5 })).status, 422);
    assert.equal(
      (await rpc("contribute_savings", { goal: goal.name, ...args })).contribution_id,
      original.contribution_id,
    );
    await api("PATCH", `accounts/${account.id}`, { archived: false, type: "mfs" });
  }
  await api("PATCH", `goals/${goal.id}`, { status: "completed" });
  assert.equal((await api("POST", path, { amount: 15 })).goal.status, "completed");
  const [late] = await overlap(
    t,
    db,
    () => rest("POST", path, { amount: 5 }),
    () => api("PATCH", `goals/${goal.id}`, { status: "archived" }),
  );
  assert.equal(late.status, 409);
  assert.equal((await rest("POST", path, { amount: 5 })).status, 409);
  const stored = records(sql);
  const retry = await rpc("contribute_savings", { goal: goal.name, ...args });
  assert.equal(retry.goal.status, "archived");
  assert.equal(retry.contribution_id, original.contribution_id);
  assert.deepEqual(records(sql), stored);
});

test("transfers remain real cash postings, with independent proof and Undo, never a source for an earmark withdrawal", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, rpc } = await moneyWorker(t, db, sql);
  const { account: bank } = await api("POST", "accounts", { name: "Checking", type: "bank", opening_balance: 1000 });
  const { account: savings } = await api("POST", "accounts", { name: "Savings", type: "savings" });
  const { goal } = await api("POST", "goals", {
    name: "Keyboard",
    target: 300,
    opening_saved: 100,
    linked_account: savings.id,
  });
  const path = `goals/${goal.id}/contribute`;
  const earmark = await api("POST", path, { account: bank.id, amount: 30, op_id: "set aside" });
  const transfer = { kind: "transfer", account: bank.id, amount: 50, op_id: "move to savings" };
  const moved = await api("POST", path, transfer);
  assert.ok(moved.transaction_id);
  assert.notEqual(moved.contribution_id, earmark.contribution_id);
  assert.equal(moved.goal.saved_minor, 18000);
  assert.equal(
    (await rpc("contribute_savings", { goal: goal.name, ...transfer })).transaction_id,
    moved.transaction_id,
  );
  assert.equal((await rest("POST", path, { account: bank.id, amount: -31 })).status, 422);
  assert.equal((await rest("POST", path, { amount: -1 })).status, 422);
  const accounts = async () =>
    (await api("GET", "accounts")).accounts.map((a: { balance_minor: number; earmarked_minor: number }) => [
      a.balance_minor,
      a.earmarked_minor,
    ]);
  assert.deepEqual(await accounts(), [
    [95000, 3000],
    [5000, 0],
  ]);
  await rpc("delete_transaction", { id: moved.transaction_id, confirm: true });
  assert.deepEqual(await accounts(), [
    [100000, 3000],
    [0, 0],
  ]);
  assert.equal(
    sql
      .prepare("SELECT SUM(amount_minor) AS n FROM money_savings_contributions WHERE goal_id=? AND deleted_at IS NULL")
      .get(goal.id)?.n,
    3000,
  );
});
