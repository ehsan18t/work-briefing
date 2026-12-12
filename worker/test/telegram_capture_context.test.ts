import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Db, type Stmt } from "../src/db.ts";
import worker from "../src/index.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function fixture(t: TestContext) {
  const { db, sql } = workspace();
  const { api } = await moneyWorker(t, db, sql);
  const alias = "HarborPocket";
  const { account } = await api("POST", "accounts", {
    name: "Orchid Ledger",
    type: "bank",
    aliases: [alias],
    opening_balance: 500,
  });
  const { bill } = await api("POST", "bills", {
    name: "Indigo Meter",
    amount: 25,
    next_due_date: "2041-03-12",
    account_id: account.id,
  });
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
  const models: string[] = [];
  const sent: string[] = [];
  const reads: string[] = [];
  t.mock.method(Db.prototype, "many", (stmts: readonly Stmt[]) => {
    for (const s of stmts) if (/\bmoney_(accounts|bills)\b/i.test(s.sql)) reads.push(s.sql);
    return db.many(stmts);
  });
  let response: object = {};
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (new URL(url).hostname === "generativelanguage.googleapis.com") {
      models.push(String(init.body));
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(response) }] } }] });
    }
    assert.equal(url, "https://api.telegram.org/botfixture/sendMessage");
    sent.push(JSON.parse(String(init.body)).text);
    return Response.json({ ok: true, result: { message_id: sent.length } });
  });
  let id = 0;
  async function receive(text: string, intent: object = {}) {
    response = intent;
    id++;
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
  return { receive, models, sent, reads, sql, account, alias, bill };
}

test("automatic, /ai and /smart work capture omit the stored financial directory", async (t) => {
  const { receive, models, sent, reads, sql, account, alias, bill } = await fixture(t);
  for (const prefix of ["", "/ai ", "/smart "]) {
    const title = `Review sprint notes ${models.length + 1}`;
    await receive(prefix + title, { action: "add_task", scope: "work", title });
    assert.match(sent.at(-1) ?? "", new RegExp(title));
    const request = models.at(-1) ?? "";
    assert.ok(request.includes(title));
    for (const value of [account.id, account.name, alias, bill.id, bill.name, bill.next_due_date]) {
      assert.ok(value && !request.includes(value), value);
    }
  }
  assert.equal(models.length, 3);
  assert.deepEqual(reads, []);
  assert.equal(sql.prepare("SELECT count(*) n FROM tasks WHERE scope='work'").get()?.n, 3);
});

test("Money references are resolved locally and quick commands do not use the model", async (t) => {
  const { receive, models, sent, sql, account, alias, bill } = await fixture(t);
  await receive(`/ai spent 12 on lunch from ${alias}`, {
    action: "money_log",
    items: [{ kind: "expense", amount: 12, merchant: "Lunch", account: alias }],
  });
  assert.equal(
    sql.prepare("SELECT account_id FROM money_transactions WHERE merchant='Lunch'").get()?.account_id,
    account.id,
  );
  assert.ok(models[0]?.includes(alias));
  assert.ok(!models[0]?.includes(account.name));
  assert.ok(!models[0]?.includes(bill.id));
  await receive(`/smart pay ${bill.id}`, { action: "money_pay_bill", target_id: bill.id, amount: 25 });
  assert.match(sent.at(-1) ?? "", /Paid bill/);
  assert.ok(models[1]?.includes(bill.id));
  assert.ok(!models[1]?.includes(bill.name));
  assert.ok(!models[1]?.includes(bill.next_due_date));
  await receive(`/spend 15 coffee ${alias}`);
  assert.equal(sql.prepare("SELECT count(*) n FROM money_transactions WHERE account_id=?").get(account.id)?.n, 3);
  await receive("/bills");
  assert.ok(sent.at(-1)?.includes(bill.name));
  await receive("/money");
  assert.equal(models.length, 2);
});
