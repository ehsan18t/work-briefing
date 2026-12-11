import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { type Db, DbError, type Stmt } from "../src/db.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

// Sequence numbers may have gaps after an interrupted allocation. Business records and
// operation receipts, in contrast, must all roll back or all commit together.
function snapshot(sql: DatabaseSync) {
  return [
    ...["money_ious", "money_transactions", "money_domain_receipts", "money_audit_log"].map((table) =>
      sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ),
    sql.prepare("SELECT * FROM money_meta WHERE key NOT LIKE 'seq:%' ORDER BY key").all(),
  ];
}

function count(sql: DatabaseSync, table: string): number {
  return Number(sql.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
}

// Hold one ordinary request just before its business transaction; let the other commit.
async function overlap<A, B>(t: TestContext, db: Db, first: () => Promise<A>, second: () => Promise<B>) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const tx = db.tx.bind(db);
  let held = false;
  const barrier = t.mock.method(db, "tx", async (writes: readonly Stmt[], guard?: Stmt) => {
    if (!held && writes.some((s) => /(?:INSERT INTO|UPDATE) money_ious/.test(s.sql))) {
      held = true;
      reached.resolve();
      await release.promise;
    }
    return tx(writes, guard);
  });
  try {
    const pending = first();
    await Promise.race([reached.promise, pending.then(() => assert.fail("first request did not reach its IOU claim"))]);
    const winner = await second();
    release.resolve();
    return [await pending, winner] as const;
  } finally {
    release.resolve();
    barrier.mock.restore();
  }
}

test("IOUs preserve signed cash, debt, certificates and original identity across REST/MCP retries in both directions", async (t) => {
  const { db, sql } = workspace();
  const { api, mcp, rpc } = await moneyWorker(t, db, sql);
  const tools = (await mcp("tools/list", {})).tools;
  for (const name of ["record_iou", "settle_iou"])
    assert.equal(tools.find((it: { name: string }) => it.name === name).inputSchema.properties.op_id.type, "string");
  const { account } = await api("POST", "accounts", { name: "Checking", type: "bank", opening_balance: 1000 });
  const balance = async () => (await api("GET", "accounts")).accounts[0].balance_minor;
  const posting = (id: string) =>
    sql
      .prepare(`SELECT t.kind, t.amount_minor, t.account_id, t.iou_id, t.posting_scope,
                        r.tx_id, r.target_id, r.amount_minor AS proved, r.operation FROM money_transactions t
                 JOIN money_domain_receipts r ON r.tx_id=t.id WHERE t.id=?`)
      .get(id);
  for (const direction of ["owed_to_me", "i_owe"]) {
    const lent = direction === "owed_to_me";
    for (const is_preexisting of [false, true]) {
      const person = `Friend ${direction} ${is_preexisting}`;
      const before = await balance();
      const args = { person, direction, is_preexisting, amount: 100, account: account.id, op_id: `record:${person}` };
      const [record, other] = await overlap(
        t,
        db,
        () => api("POST", "ious", args),
        () => rpc("record_iou", args),
      );
      assert.deepEqual(record, other);
      const id = record.iou.id;
      assert.equal(record.iou.is_preexisting, is_preexisting);
      assert.equal(record.iou.principal_minor, 10000);
      assert.equal(record.iou.remaining_minor, 10000);
      assert.equal(record.iou.source_tx_id, record.transaction_id);
      assert.equal(record.iou.account_id, is_preexisting ? null : account.id);
      const opened = before + (is_preexisting ? 0 : lent ? -10000 : 10000);
      assert.equal(await balance(), opened);
      if (is_preexisting) {
        assert.equal(record.transaction_id, null);
      } else {
        const tx = posting(record.transaction_id);
        assert.ok(tx);
        assert.deepEqual(
          [
            tx.tx_id,
            tx.kind,
            tx.account_id,
            tx.iou_id,
            tx.target_id,
            tx.amount_minor,
            tx.proved,
            tx.posting_scope,
            tx.operation,
          ],
          [
            record.transaction_id,
            lent ? "expense" : "income",
            account.id,
            id,
            id,
            10000,
            10000,
            "iou_origin",
            "iou_origin",
          ],
        );
      }
      const pay = { amount: 65, account: account.id, op_id: `part:${id}` };
      const partial = await api("POST", `ious/${id}/settle`, pay);
      assert.equal(partial.iou.status, "partial");
      assert.equal(partial.iou.remaining_minor, 3500);
      assert.equal(await balance(), opened + (lent ? 6500 : -6500));
      const tx = posting(partial.transaction_id);
      assert.ok(tx);
      assert.deepEqual(
        [tx.kind, tx.account_id, tx.iou_id, tx.target_id, tx.amount_minor, tx.proved, tx.operation],
        [lent ? "refund" : "expense", account.id, id, id, 6500, 6500, "iou_repayment"],
      );
      const close = { id: person, account: account.id, op_id: `finish:${id}` };
      const final = await rpc("settle_iou", close);
      assert.equal(final.iou.status, "settled");
      assert.equal(final.iou.remaining_minor, 0);
      assert.equal(final.iou.revision, 3);
      assert.equal(await balance(), opened + (lent ? 10000 : -10000));
      const done = snapshot(sql);
      assert.deepEqual(await rpc("settle_iou", close), final);
      assert.deepEqual(await rpc("settle_iou", { id: person, ...pay }), {
        iou: final.iou,
        transaction_id: partial.transaction_id,
      });
      assert.deepEqual(await api("POST", "ious", args), { iou: final.iou, transaction_id: record.transaction_id });
      assert.deepEqual(snapshot(sql), done);
      await rpc("delete_transaction", { id: final.transaction_id, confirm: true });
      assert.equal(sql.prepare("SELECT remaining_minor FROM money_ious WHERE id=?").get(id)?.remaining_minor, 3500);
      assert.equal(await balance(), opened + (lent ? 6500 : -6500));
    }
  }
  assert.equal(count(sql, "money_ious"), 4);
});

test("every write boundary rolls back; a lost committed response replays without extra IOU, cash or audit", async (t) => {
  const { db, sql } = workspace();
  const { api, rest, rpc } = await moneyWorker(t, db, sql);
  t.mock.method(console, "error", () => {});
  const origin = { person: "Kim", direction: "i_owe", amount: 100, op_id: "cash origin" };
  const preexisting = { ...origin, person: "Lina", is_preexisting: true, op_id: "opening balance" };
  const seed = await rpc("record_iou", { ...preexisting, op_id: "repayment seed" });
  const id = seed.iou.id;
  const pay = { amount: 40, op_id: "repayment" };
  const txWrites = ["INSERT ON money_transactions", "INSERT ON money_audit_log WHEN NEW.entity_type='transaction'"];
  const domainAudit = "INSERT ON money_audit_log WHEN NEW.entity_type='iou'";
  const proof = "INSERT ON money_domain_receipts";
  for (const flow of [
    {
      path: "ious",
      input: origin,
      tool: "record_iou",
      args: origin,
      cuts: [...txWrites, "INSERT ON money_ious", proof, domainAudit],
    },
    {
      path: "ious",
      input: preexisting,
      tool: "record_iou",
      args: preexisting,
      cuts: ["INSERT ON money_ious", domainAudit, "INSERT ON money_meta WHEN NEW.key NOT LIKE 'seq:%'"],
    },
    {
      path: `ious/${id}/settle`,
      input: pay,
      tool: "settle_iou",
      args: { id, ...pay },
      cuts: [...txWrites, "UPDATE ON money_ious", proof, domainAudit],
    },
  ]) {
    const before = snapshot(sql);
    for (const cut of flow.cuts) {
      sql.exec(`CREATE TEMP TRIGGER fixture_cut AFTER ${cut} BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END`);
      try {
        assert.equal((await rest("POST", flow.path, flow.input)).status, 500, cut);
        assert.deepEqual(snapshot(sql), before, cut);
      } finally {
        sql.exec("DROP TRIGGER fixture_cut");
      }
    }
    const tx = db.tx.bind(db);
    const lost = t.mock.method(db, "tx", async (writes: readonly Stmt[], guard?: Stmt) => {
      const result = await tx(writes, guard);
      if (writes.some((s) => /(?:INSERT INTO|UPDATE) money_ious/.test(s.sql)))
        throw new DbError("fixture: response lost");
      return result;
    });
    try {
      assert.equal((await rest("POST", flow.path, flow.input)).status, 500);
    } finally {
      lost.mock.restore();
    }
    const committed = snapshot(sql);
    assert.notDeepEqual(committed, before);
    const original = await rpc(flow.tool, flow.args);
    assert.deepEqual(await api("POST", flow.path, flow.input), original);
    assert.deepEqual(snapshot(sql), committed);
  }
  assert.equal(count(sql, "money_ious"), 3);
  assert.equal(count(sql, "money_transactions"), 2);
  assert.equal(count(sql, "money_domain_receipts"), 2);
  assert.equal(sql.prepare("SELECT status,remaining_minor FROM money_ious WHERE id=?").get(id)?.remaining_minor, 6000);
  const before = snapshot(sql);
  sql.exec(
    `CREATE TEMP TRIGGER fixture_cut AFTER ${domainAudit} BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END`,
  );
  assert.equal((await rest("POST", `ious/${id}/forgive`, {})).status, 500);
  sql.exec("DROP TRIGGER fixture_cut");
  assert.deepEqual(snapshot(sql), before);
});

test("distinct affordable partial repayments accumulate; a shared key posts once and either retry returns current debt", async (t) => {
  const { db, sql } = workspace();
  const { api, rpc } = await moneyWorker(t, db, sql);
  for (const sameKey of [false, true]) {
    const person = sameKey ? "Sam" : "Rory";
    const { iou } = await api("POST", "ious", { person, direction: "owed_to_me", amount: 100, is_preexisting: true });
    const path = `ious/${iou.id}/settle`;
    const slow = { amount: 35, op_id: `slow:${person}` };
    const fast = sameKey ? slow : { amount: 65, op_id: `fast:${person}` };
    const [last, first] = await overlap(
      t,
      db,
      () => api("POST", path, slow),
      () => rpc("settle_iou", { id: person, ...fast }),
    );
    assert.equal(last.transaction_id === first.transaction_id, sameKey);
    assert.equal(last.iou.status, sameKey ? "partial" : "settled");
    assert.equal(last.iou.remaining_minor, sameKey ? 6500 : 0);
    assert.equal(last.iou.revision, sameKey ? 2 : 3);
    const rows = sql
      .prepare("SELECT count(*) AS n, sum(amount_minor) AS total FROM money_transactions WHERE iou_id=?")
      .get(iou.id);
    assert.equal(rows?.n, sameKey ? 1 : 2);
    assert.equal(rows.total, sameKey ? 3500 : 10000);
    const done = snapshot(sql);
    assert.equal((await rpc("settle_iou", { id: person, ...slow })).transaction_id, last.transaction_id);
    assert.equal((await api("POST", path, fast)).transaction_id, first.transaction_id);
    assert.deepEqual(snapshot(sql), done);
  }
});

test("repayment and write-off claim the same version; stale full, excessive, and Undo races leave the winner intact", async (t) => {
  const { db, sql } = workspace();
  const { rest, rpc } = await moneyWorker(t, db, sql);
  for (const mode of ["pay-then-forgive", "forgive-then-pay", "default", "over", "undo"]) {
    const { iou } = await rpc("record_iou", { person: mode, direction: "i_owe", amount: 100, is_preexisting: true });
    const id = iou.id;
    const pay = `ious/${id}/settle`;
    const earlier = mode === "undo" ? await rpc("settle_iou", { id, amount: 20 }) : null;
    const [stale] = await overlap(
      t,
      db,
      () =>
        mode === "pay-then-forgive"
          ? rest("POST", `ious/${id}/forgive`, {})
          : rest("POST", pay, mode === "default" ? {} : { amount: mode === "over" ? 90 : 20 }),
      () =>
        mode === "forgive-then-pay"
          ? rpc("settle_iou", { id, forgive: true })
          : mode === "undo"
            ? rpc("delete_transaction", { id: earlier.transaction_id, confirm: true })
            : rpc("settle_iou", { id, amount: 40 }),
    );
    assert.equal(stale.status, 409, mode);
    assert.equal((await stale.json()).error, "iou_changed");
    const row = sql.prepare("SELECT status,remaining_minor,revision FROM money_ious WHERE id=?").get(id);
    const current = sql
      .prepare("SELECT count(*) AS n FROM money_transactions WHERE iou_id=? AND deleted_at IS NULL")
      .get(id);
    if (mode === "undo") {
      assert.equal(current?.n, 0);
      assert.deepEqual([row?.status, row?.remaining_minor, row?.revision], ["open", 10000, 3]);
    } else if (mode === "forgive-then-pay") {
      assert.equal(current?.n, 0);
      assert.deepEqual([row?.status, row?.remaining_minor, row?.revision], ["forgiven", 0, 2]);
    } else {
      assert.equal(current?.n, 1);
      assert.deepEqual([row?.status, row?.remaining_minor, row?.revision], ["partial", 6000, 2]);
    }
  }
});

test("a new opening never guesses an old day-one debt by its terms; certified repayments on old debt still undo", async (t) => {
  const { db, sql } = workspace((old) => {
    old
      .prepare(`INSERT INTO money_ious
       (id,person,direction,principal_minor,remaining_minor,currency,is_preexisting,status,note,revision,created_at,updated_at)
       VALUES ('IOU-017','June','i_owe',5000,5000,'BDT',1,'open','Day-one balance',1,'old','old')`)
      .run();
  });
  const { api, rpc } = await moneyWorker(t, db, sql);
  const older = () => sql.prepare("SELECT * FROM money_ious WHERE id='IOU-017'").get();
  const initial = older();
  const separate = {
    person: "June",
    direction: "i_owe",
    amount: 50,
    is_preexisting: true,
    note: "Day-one balance",
    op_id: "another outstanding debt",
  };
  const opening = await api("POST", "ious", separate);
  assert.notEqual(opening.iou.id, "IOU-017");
  assert.equal(opening.transaction_id, null);
  assert.equal((await rpc("record_iou", separate)).iou.id, opening.iou.id);
  assert.deepEqual(older(), initial);
  assert.equal(count(sql, "money_transactions"), 0);
  const paid = await rpc("settle_iou", { id: "IOU-017", amount: 20, op_id: "first certified installment" });
  assert.equal(paid.iou.remaining_minor, 3000);
  await rpc("delete_transaction", { id: paid.transaction_id, confirm: true });
  assert.equal(older()?.remaining_minor, 5000);
  assert.equal(older()?.status, "open");
  assert.equal(older()?.source_tx_id, null);
  assert.equal(count(sql, "money_domain_receipts"), 1);
});
