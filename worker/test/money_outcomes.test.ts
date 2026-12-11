// Synthetic Worker.fetch requests, in-memory SQLite, and in-process Telegram/model transports.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Db, type Stmt } from "../src/db.ts";
import worker from "../src/index.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

const entry = (merchant: string) => ({ kind: "expense", amount: 12, merchant });
const items = [entry("Bus"), entry("Lunch"), entry("Book")];
const status = (batch: { results: { position: number; status: string }[] }) =>
  batch.results.map((r) => [r.position, r.status]);

function storageFault(t: TestContext, db: Db, rule: (stmts: readonly Stmt[]) => boolean, afterCommit: boolean) {
  let armed = true;
  t.mock.method(Db.prototype, "tx", async (s: readonly Stmt[], guard?: Stmt, mode?: "read" | "write") => {
    if (!armed || !rule(s)) return db.tx(s, guard, mode);
    armed = false;
    if (afterCommit) await db.tx(s, guard, mode);
    throw Error("Simulated unavailable storage acknowledgement");
  });
  return () => assert.equal(armed, false, "the synthetic interruption actually ran");
}

test("MCP tracks exact ordered batch slots, explicit keys and invalid inputs without hiding receipts", async (t) => {
  const { db, sql } = workspace();
  const { mcp, rpc } = await moneyWorker(t, db, sql);
  const invoice = {
    op_id: "o".repeat(120),
    items: [items[0], null, { ...items[1], amount: 0 }, { ...items[0], op_id: "bus-return" }],
  };
  const first = await rpc("log_transaction", invoice);
  assert.deepEqual(status(first), [
    [1, "posted"],
    [2, "rejected"],
    [3, "rejected"],
    [4, "posted"],
  ]);
  assert.equal(first.posted, 2);
  assert.equal(first.requested, 4);
  const ids = [first.results[0].transaction.id, first.results[3].transaction.id];
  assert.notEqual(...(ids as [string, string]));
  assert.equal((await rpc("log_transaction", { ...items[0], op_id: "bus-return" })).transaction.id, ids[1]);
  const replay = await rpc("log_transaction", invoice);
  assert.deepEqual(
    replay.results
      .filter((r: { status: string }) => r.status === "posted")
      .map((r: { transaction: { id: string } }) => r.transaction.id),
    ids,
  );
  for (const args of [
    { ...invoice, items: [...invoice.items].reverse() },
    {
      op_id: "repeated",
      items: [
        { ...items[0], op_id: "same" },
        { ...items[1], op_id: "same" },
      ],
    },
    { items: Array.from({ length: 16 }, () => items[0]) },
  ]) {
    const result = await mcp("tools/call", { name: "log_transaction", arguments: args });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /no items were posted|none of the 16 items were posted/i);
  }
  assert.equal(sql.prepare("SELECT count(*) n FROM money_transactions").get()?.n, 2);
});

test("ambiguous mid-batch COMMIT and lost final response replay the same receipts including split effects", async (t) => {
  const { db, sql } = workspace();
  const { rpc } = await moneyWorker(t, db, sql);
  const args = {
    op_id: "intended-purchases",
    items: [items[0], { ...items[1], split_with: [{ person: "Pat" }] }, items[2]],
  };
  const fault = storageFault(t, db, (s) => s.some((q) => q.sql.includes("INSERT INTO money_ious")), true);
  const part = await rpc("log_transaction", args);
  fault();
  assert.deepEqual(status(part), [
    [1, "posted"],
    [2, "unknown"],
    [3, "not_attempted"],
  ]);
  const ids = () =>
    sql
      .prepare("SELECT id FROM money_transactions WHERE op_id IS NOT NULL ORDER BY id")
      .all()
      .map((r) => r.id);
  const before = ids();
  assert.equal(before.length, 2);
  assert.equal(part.results[0].transaction.id, before[0]);
  const intact = await rpc("log_transaction", args);
  assert.deepEqual(
    intact.results.slice(0, 2).map((r: { transaction: { id: string } }) => r.transaction.id),
    before,
  );
  assert.equal(intact.posted, 3);
  const finalIds = ids();
  // Treat the entire preceding response as lost. There is no caller-side receipt cache.
  assert.deepEqual(
    (await rpc("log_transaction", args)).results.map((r: { transaction: { id: string } }) => r.transaction.id),
    finalIds,
  );
  assert.deepEqual(ids(), finalIds);
  assert.equal(sql.prepare("SELECT count(*) n FROM money_ious").get()?.n, 1);
  assert.equal(sql.prepare("SELECT count(*) n FROM money_audit_log WHERE entity_type='transaction'").get()?.n, 3);
});

test("REST and MCP single acknowledge committed posting even if the optional summary fails", async (t) => {
  for (const surface of ["rest", "mcp"])
    await t.test(surface, async (t) => {
      const { db, sql } = workspace();
      const { api, rpc } = await moneyWorker(t, db, sql);
      const fail = storageFault(t, db, (s) => s.some((q) => q.sql.includes("FROM money_bills")), false);
      const input = { ...entry("Snack"), op_id: "one-snack" };
      const post = () => (surface === "rest" ? api("POST", "transactions", input) : rpc("log_transaction", input));
      const receipt = await post();
      fail();
      assert.equal(receipt.summary_status, "unavailable");
      assert.match(receipt.transaction.id, /^TX-/);
      const replay = await post();
      assert.equal(replay.transaction.id, receipt.transaction.id);
      assert.equal(replay.summary_status, "available");
      assert.equal(sql.prepare("SELECT count(*) n FROM money_transactions").get()?.n, 1);
    });
});

async function telegram(t: TestContext) {
  const { db, sql, settings } = workspace();
  const client = await moneyWorker(t, db, sql);
  settings.notifications.money_post_log_pulse = true;
  sql.prepare("UPDATE settings SET data_json=? WHERE id=1").run(JSON.stringify(settings));
  sql
    .prepare("INSERT INTO telegram_links(chat_id,user_id,telegram_user_id,linked_at) VALUES('18','owner','18','now')")
    .run();
  const env = {
    CONTROL_DB_URL: "https://control.invalid",
    TURSO_GROUP_TOKEN: "fixture",
    TELEGRAM_BOT_TOKEN: "fixture",
    TELEGRAM_WEBHOOK_SECRET: "fixture",
    GEMINI_API_KEY: "fixture",
  } as Env;
  let intent: unknown;
  let parses = 0;
  let drop = false;
  const sent: { text: string; reply_markup?: { inline_keyboard: { callback_data: string }[][] } }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (new URL(url).hostname === "generativelanguage.googleapis.com") {
      parses++;
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(intent) }] } }] });
    }
    assert.equal(url, "https://api.telegram.org/botfixture/sendMessage");
    if (drop) {
      drop = false;
      return Response.json({ ok: false, description: "Temporary delivery interruption" }, { status: 503 });
    }
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, result: { message_id: sent.length } });
  });
  async function receive(id: number, text = "Lunch and fares") {
    const pending: Promise<unknown>[] = [];
    const res = await worker.fetch(
      new Request("https://app.invalid/api/telegram/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "fixture", "Content-Type": "application/json" },
        body: JSON.stringify({
          update_id: id,
          message: {
            date: Math.floor(Date.now() / 1000),
            message_id: id,
            chat: { id: 18, type: "private" },
            from: { id: 18 },
            text,
          },
        }),
      }),
      env,
      { waitUntil: (p: Promise<unknown>) => pending.push(p) } as ExecutionContext,
    );
    await Promise.all(pending);
    assert.equal(res.status, 200);
  }
  return {
    ...client,
    db,
    sql,
    sent,
    receive,
    parse: (v: unknown) => {
      intent = v;
    },
    parses: () => parses,
    drop: () => {
      drop = true;
    },
  };
}

test("Telegram resumes the frozen capture, including original accounts, rather than asking the model again", async (t) => {
  const a = await telegram(t);
  const bank = (await a.api("POST", "accounts", { name: "Old account", type: "bank", aliases: ["Daily"] })).account;
  const target = (await a.api("POST", "accounts", { name: "Wallet", type: "cash" })).account;
  await a.api("POST", "accounts", { name: "New account", type: "bank" });
  const transfer = { kind: "transfer", amount: 12, account: "Daily", merchant: "Cash withdrawal" }; // implicit unique cash destination
  a.parse({ action: "money_log", items: [items[0], items[1], transfer] });
  let n = 0;
  const fail = storageFault(
    t,
    a.db,
    (s) => s.some((q) => q.sql.includes("INSERT INTO money_transactions")) && ++n === 2,
    true,
  );
  await a.receive(20);
  fail();
  assert.match(a.sent.at(-1)?.text ?? "", /#2 <b>not confirmed<\/b>/);
  assert.match(a.sent.at(-1)?.text ?? "", /#3 <b>not attempted<\/b>/);
  await a.api("PATCH", `accounts/${bank.id}`, { name: "Renamed", type: "bank", aliases: [] });
  await a.api("POST", "accounts", { name: "Second cash", type: "cash" });
  a.parse({ action: "money_log", items: [entry("Must not be reparsed")] });
  await a.receive(20);
  assert.equal(a.parses(), 1);
  assert.match(a.sent.at(-1)?.text ?? "", /Logged 3 items/);
  const row = a.sql.prepare("SELECT account_id,to_account_id FROM money_transactions WHERE kind='transfer'").get();
  assert.deepEqual({ ...row }, { account_id: bank.id, to_account_id: target.id });
  assert.equal(a.sql.prepare("SELECT count(*) n FROM money_transactions").get()?.n, 3);
  assert.equal(a.sql.prepare("SELECT value FROM money_meta WHERE key LIKE 'telegram-log:%'").get()?.value, "sent");
  await a.receive(21);
  assert.equal(a.parses(), 2);
  assert.equal(a.sql.prepare("SELECT count(*) n FROM money_transactions").get()?.n, 4);
});

test("Telegram accounts for malformed/over-limit slots, and re-delivers a lost /spend receipt without posting again", async (t) => {
  const a = await telegram(t);
  a.parse({ action: "money_log", items: [items[0], {}, null, items[1]] });
  await a.receive(30);
  const mixed = a.sent.at(-1)?.text ?? "";
  assert.match(mixed, /Logged 2 items/);
  assert.match(mixed, /#2 <b>rejected/);
  assert.match(mixed, /#3 <b>rejected/);
  assert.match(mixed, /#4 <code>TX-/);
  a.parse({ action: "money_log", items: Array.from({ length: 11 }, () => items[0]) });
  await a.receive(31);
  assert.match(a.sent.at(-1)?.text ?? "", /None of the 11 items were posted/i);
  const fail = storageFault(t, a.db, (s) => s.some((q) => q.sql.includes("FROM money_bills")), false);
  const oldCount = a.sent.length;
  a.drop();
  await a.receive(32, "/spend 28 Bus");
  fail();
  assert.equal(a.sent.length, oldCount);
  const before = a.sql.prepare("SELECT id FROM money_transactions WHERE merchant='Bus' AND amount_minor=2800").get();
  assert.ok(before);
  await a.receive(32, "/spend 28 Bus");
  assert.ok(a.sent.at(-1)?.text.includes(String(before.id)));
  assert.match(a.sent.at(-1)?.text ?? "", /summary unavailable/i);
  assert.equal(a.sql.prepare("SELECT count(*) n FROM money_transactions").get()?.n, 3);
});

test("lost Telegram staging acknowledgement does not ask for a new purchase; same update resumes once", async (t) => {
  const a = await telegram(t);
  a.parse({ action: "money_log", items: [items[0]] });
  const check = storageFault(
    t,
    a.db,
    (s) => s.some((q) => q.sql.includes("count(*) FROM money_meta") && q.sql.includes("INSERT OR IGNORE")),
    true,
  );
  await a.receive(40);
  check();
  assert.match(a.sent.at(-1)?.text ?? "", /could not confirm.*check the ledger/i);
  assert.doesNotMatch(a.sent.at(-1)?.text ?? "", /please try again/i);
  assert.equal(a.sql.prepare("SELECT count(*) n FROM money_transactions").get()?.n, 0);
  await a.receive(40);
  await a.receive(40);
  assert.equal(a.parses(), 1);
  assert.equal(a.sql.prepare("SELECT count(*) n FROM money_transactions").get()?.n, 1);
});

test("concurrent MCP callers recovering the same batch obtain the same ordered IDs and financial effects", async (t) => {
  const { db, sql } = workspace();
  const { rpc } = await moneyWorker(t, db, sql);
  const args = { items, op_id: "same-concurrent-intent" };
  const [a, b] = await Promise.all([rpc("log_transaction", args), rpc("log_transaction", args)]);
  const receipts = (v: typeof a) => v.results.map((r: { transaction: { id: string } }) => r.transaction.id);
  assert.deepEqual(receipts(a), receipts(b));
  assert.equal(a.posted, 3);
  assert.equal(b.posted, 3);
  assert.equal(sql.prepare("SELECT count(*) n FROM money_transactions").get()?.n, 3);
});

test("keyed MCP recovery pins the original day, salary month and both account IDs; a retired original is not redirected", async (t) => {
  const { db, sql, settings } = workspace();
  const { api, rpc } = await moneyWorker(t, db, sql);
  const bank = (await api("POST", "accounts", { name: "Bank North", type: "bank", aliases: ["Daily"] })).account;
  const cash = (await api("POST", "accounts", { name: "Pocket", type: "cash" })).account;
  const other = (await api("POST", "accounts", { name: "Bank South", type: "bank" })).account;
  let ms = Date.parse("2026-12-22T10:00:00Z");
  t.mock.method(Date, "now", () => ms);
  const args = {
    op_id: "late-month-shopping",
    items: [
      items[0],
      { kind: "transfer", amount: 30, account: "Daily" },
      { kind: "income", amount: 20, category: "Salary", account: "Daily", note: "Private payroll reference" },
      { ...items[1], account: other.id },
    ],
  };
  let n = 0;
  const fail = storageFault(
    t,
    db,
    (s) => s.some((q) => q.sql.includes("INSERT INTO money_transactions")) && ++n === 2,
    false,
  );
  const partial = await rpc("log_transaction", args);
  fail();
  assert.deepEqual(status(partial), [
    [1, "posted"],
    [2, "unknown"],
    [3, "not_attempted"],
    [4, "not_attempted"],
  ]);
  const manifest = String(
    sql.prepare("SELECT value FROM money_meta WHERE key LIKE 'log-batch:%:manifest'").get()?.value,
  );
  assert.ok(manifest.includes(bank.id));
  assert.ok(!manifest.includes("Private payroll reference"));
  assert.ok(!manifest.includes("Daily"));
  ms = Date.parse("2027-01-02T10:00:00Z");
  settings.money.early_salary_day = 28;
  sql.prepare("UPDATE settings SET data_json=? WHERE id=1").run(JSON.stringify(settings));
  await api("PATCH", `accounts/${bank.id}`, { name: "Renamed Bank", type: "bank", aliases: [] });
  await api("POST", "accounts", { name: "New bank", type: "bank", aliases: ["Daily"] });
  await api("POST", "accounts", { name: "New wallet", type: "cash" });
  await api("DELETE", `accounts/${other.id}`);
  const next = await rpc("log_transaction", args);
  assert.deepEqual(status(next), [
    [1, "posted"],
    [2, "posted"],
    [3, "posted"],
    [4, "not_attempted"],
  ]);
  assert.equal(next.results[0].transaction.id, partial.results[0].transaction.id);
  assert.equal(next.results[1].transaction.account_id, bank.id);
  assert.equal(next.results[1].transaction.to_account_id, cash.id);
  assert.equal(next.results[2].transaction.account_id, bank.id);
  assert.equal(next.results[2].transaction.occurred_on, "2026-12-22");
  assert.equal(next.results[2].transaction.budget_month, "2027-01");
  assert.match(next.results[3].message, /original batch account/i);
  const fresh = await rpc("log_transaction", { op_id: "january", items: [{ ...items[0], account: "Daily" }] });
  assert.notEqual(fresh.results[0].transaction.account_id, bank.id);
  assert.equal(fresh.results[0].transaction.occurred_on, "2027-01-02");
});

test("a lost MCP manifest acknowledgement reports every not-attempted member; the retained key resumes", async (t) => {
  const { db, sql } = workspace();
  const { rpc } = await moneyWorker(t, db, sql);
  const args = { op_id: "manifest-ack", items };
  const fail = storageFault(
    t,
    db,
    (s) => s.some((q) => q.sql.includes("INSERT OR IGNORE INTO money_meta (key, value) VALUES (?, ?)")),
    true,
  );
  const first = await rpc("log_transaction", args);
  fail();
  assert.deepEqual(status(first), [
    [1, "not_attempted"],
    [2, "not_attempted"],
    [3, "not_attempted"],
  ]);
  assert.equal(sql.prepare("SELECT count(*) n FROM money_transactions").get()?.n, 0);
  const completed = await rpc("log_transaction", args);
  assert.equal(completed.posted, 3);
});
