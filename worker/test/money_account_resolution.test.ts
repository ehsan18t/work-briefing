import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveAccountFromList, saveAccount } from "../src/money.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

test("account resolution prefers IDs and names, then requires a unique alias regardless of order", async () => {
  const { db, settings } = workspace();
  const a = await saveAccount(db, settings, { name: "Pocket", type: "cash", aliases: ["Épargne", "cash"] });
  const b = await saveAccount(db, settings, {
    name: "Épargne",
    type: "bank",
    aliases: ["Cash", "Daily", "DAILY", a.id],
  });
  for (const pool of [
    [a, b],
    [b, a],
  ]) {
    assert.equal(resolveAccountFromList(pool, a.id.toLowerCase()), a);
    assert.equal(resolveAccountFromList(pool, " éPARGNE "), b);
    assert.equal(resolveAccountFromList(pool, "cash"), null);
    assert.equal(resolveAccountFromList(pool, "daily"), b);
    assert.equal(resolveAccountFromList(pool, "wallet"), a);
    assert.equal(resolveAccountFromList(pool, "pock"), a);
  }
});

test("duplicate legacy names cannot fall through to an alias or type, including when archived rows are allowed", async () => {
  const { db, settings } = workspace();
  const a = await saveAccount(db, settings, { name: "Cash", type: "cash" });
  const b = await saveAccount(db, settings, { name: "Other", type: "bank", aliases: ["cash"] });
  const duplicate = { ...b, name: " CASH " };
  assert.equal(resolveAccountFromList([a, duplicate], "cash"), null);
  const archived = { ...duplicate, archived: true };
  assert.equal(resolveAccountFromList([a, archived], "cash"), a);
  assert.equal(resolveAccountFromList([a, archived], "cash", { allowArchived: true }), null);
  assert.equal(resolveAccountFromList([a, archived], b.id), null);
  assert.equal(resolveAccountFromList([a, archived], b.id, { allowArchived: true }), archived);
});

test("REST, MCP and staged batches refuse ambiguous aliases without posting to the wrong account", async (t) => {
  const { db, sql, settings } = workspace();
  const { rest, api, mcp, rpc } = await moneyWorker(t, db, sql);
  const a = await saveAccount(db, settings, { name: "Alpha", type: "cash", aliases: ["Beta", "cash"] });
  const b = await saveAccount(db, settings, { name: "Beta", type: "bank", aliases: ["CASH"] });
  const ambiguous = { kind: "expense", amount: 1, account: "cash" };
  assert.equal((await rest("POST", "transactions", ambiguous)).status, 422);
  assert.equal((await mcp("tools/call", { name: "log_transaction", arguments: ambiguous })).isError, true);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_transactions").get()?.n, 0);

  const named = { ...ambiguous, account: "beta" };
  assert.equal((await api("POST", "transactions", named)).transaction.account_id, b.id);
  assert.equal((await rpc("log_transaction", named)).transaction.account_id, b.id);
  const batch = await rpc("log_transaction", {
    op_id: "resolution",
    items: [ambiguous, named, { ...ambiguous, account_id: a.id }],
  });
  assert.equal(batch.results[0].status, "rejected");
  assert.equal(batch.results[1].transaction.account_id, b.id);
  assert.equal(batch.results[2].transaction.account_id, a.id);
  assert.deepEqual(
    sql
      .prepare("SELECT account_id FROM money_transactions ORDER BY id")
      .all()
      .map((r) => r.account_id),
    [b.id, b.id, b.id, a.id],
  );
});
