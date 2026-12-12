import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { sha256 } from "../src/crypto.ts";
import { Db, type Stmt } from "../src/db.ts";
import worker from "../src/index.ts";
import { createTelegramLinkToken, disconnectTelegram } from "../src/telegram.ts";
import { toUser } from "../src/users.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

const code = "wbtg_synthetic";
const linked = /^<b>Linked!/;
const invalid = /invalid or expired/;

async function setup(t: TestContext) {
  const { db, sql } = workspace();
  await moneyWorker(t, db, sql);
  const env = {
    CONTROL_DB_URL: "https://control.invalid",
    TURSO_GROUP_TOKEN: "fixture",
    TELEGRAM_BOT_TOKEN: "fixture",
    TELEGRAM_WEBHOOK_SECRET: "fixture",
  } as Env;
  const hash = await sha256(code);
  const expires = "2099-04-15T00:00:00.000Z";
  sql.prepare("INSERT INTO telegram_link_tokens VALUES (?, 'owner', ?)").run(hash, expires);
  const replies: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { username: "fixture_bot" } });
    assert.equal(url, "https://api.telegram.org/botfixture/sendMessage");
    replies.push(JSON.parse(String(init.body)).text);
    return Response.json({ ok: true, result: { message_id: replies.length } });
  });
  async function receive({
    id = 1,
    mid = 3,
    chat = 18,
    sender = chat,
    token = code,
    username = "first",
    type = "private",
  } = {}) {
    const res = await worker.fetch(
      new Request("https://app.invalid/api/telegram/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "fixture", "Content-Type": "application/json" },
        body: JSON.stringify({
          update_id: id,
          message: {
            message_id: mid,
            chat: { id: chat, type },
            from: { id: sender, username },
            text: `/start ${token}`,
          },
        }),
      }),
      env,
      {} as ExecutionContext,
    );
    assert.equal(res.status, 200);
    return replies.at(-1) ?? "";
  }
  const changes = () => sql.prepare("SELECT total_changes() n").get()?.n;
  return { db, sql, env, receive, replies, hash, expires, changes };
}

test("only the original delivery repeats the acknowledgment, without changing the link or expiry", async (t) => {
  const { sql, receive, hash, expires, changes, replies } = await setup(t);
  await receive({ type: "group" });
  await receive({ sender: 22 });
  assert.equal(replies.length, 0);
  const original = await receive();
  assert.match(original, linked);
  const before = changes();
  assert.equal(await receive({ username: "changed" }), original);
  const [receipt] = sql.prepare("SELECT token_hash,expires_at FROM telegram_link_tokens").all();
  assert.equal(receipt?.expires_at, expires);
  assert.notEqual(receipt?.token_hash, hash);
  assert.ok(!String(receipt?.token_hash).includes(code));
  for (const other of [{ id: 2 }, { mid: 4 }, { chat: 19 }, { token: "wbtg_other" }])
    assert.match(await receive(other), invalid);
  assert.equal(changes(), before);
  sql.exec("UPDATE telegram_link_tokens SET expires_at='2001-01-01T00:00:00Z'");
  assert.match(await receive(), invalid);
});

test("a missing commit acknowledgment recovers only the committed receipt", async (t) => {
  const { db, receive, changes } = await setup(t);
  t.mock.method(Db.prototype, "tx", async (stmts: readonly Stmt[], guard?: Stmt) => {
    await db.tx(stmts, guard);
    throw Error("synthetic response lost");
  });
  assert.match(await receive(), linked);
  const before = changes();
  assert.match(await receive(), linked);
  assert.equal(changes(), before);
});

test("a failed binding rolls back token consumption and preserves the previous link", async (t) => {
  const { sql, receive, hash } = await setup(t);
  t.mock.method(console, "error", () => {});
  sql.exec(`INSERT INTO telegram_links(chat_id,user_id,telegram_user_id,linked_at) VALUES('19','owner','19','now');
    CREATE TRIGGER stop_insert BEFORE INSERT ON telegram_links BEGIN SELECT RAISE(ABORT,'fixture'); END;`);
  assert.doesNotMatch(await receive(), linked);
  assert.equal(sql.prepare("SELECT token_hash FROM telegram_link_tokens").get()?.token_hash, hash);
  assert.equal(sql.prepare("SELECT chat_id FROM telegram_links").get()?.chat_id, "19");
  sql.exec("DROP TRIGGER stop_insert");
  assert.match(await receive(), linked);
  assert.equal(sql.prepare("SELECT chat_id FROM telegram_links").get()?.chat_id, "18");
});

test("replacement, changed binding and disconnect invalidate prior receipts", async (t) => {
  const { sql, env, db, receive } = await setup(t);
  assert.match(await receive(), linked);
  sql.exec("UPDATE telegram_links SET chat_id='19',telegram_user_id='19'");
  assert.match(await receive(), invalid);
  sql.exec("UPDATE telegram_links SET chat_id='18',telegram_user_id='18'");
  const user = await db.one("SELECT * FROM users WHERE id='owner'");
  assert.ok(user);
  const replacement = await createTelegramLinkToken(env, toUser(user));
  assert.match(await receive(), invalid);
  assert.match(await receive({ token: replacement.token }), linked);
  await disconnectTelegram(env, db, "owner");
  assert.match(await receive({ token: replacement.token }), invalid);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM telegram_links").get()?.n, 0);
});

test("concurrent deliveries bind one private chat; an occupied chat cannot be reassigned", async (t) => {
  const { sql, receive, replies } = await setup(t);
  await Promise.all([receive(), receive({ chat: 19 })]);
  assert.equal(replies.filter((s) => linked.test(s)).length, 1);
  assert.equal(replies.filter((s) => invalid.test(s)).length, 1);
  const chat = Number(sql.prepare("SELECT chat_id FROM telegram_links").get()?.chat_id);
  assert.match(await receive({ chat }), linked);
  const token = "wbtg_another";
  sql.exec(
    "INSERT INTO users(id,email,name,db_name,db_url,created_at) VALUES('other','other@example.invalid','Other','test','https://other.invalid','now')",
  );
  sql.prepare("INSERT INTO telegram_link_tokens VALUES(?, 'other', '2099-01-01')").run(await sha256(token));
  assert.match(await receive({ chat, token }), /another Work Briefing account/);
  assert.match(await receive({ chat: 20, token }), invalid);
  assert.equal(sql.prepare("SELECT user_id FROM telegram_links").get()?.user_id, "owner");
});

test("expired codes cannot bind and a delivery without a valid identity cannot replay", async (t) => {
  const { sql, receive, expires } = await setup(t);
  sql.exec("UPDATE telegram_link_tokens SET expires_at='2000-01-01T00:00:00.000Z'");
  assert.match(await receive(), invalid);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM telegram_links").get()?.n, 0);
  sql.prepare("UPDATE telegram_link_tokens SET expires_at=?").run(expires);
  assert.match(await receive({ mid: 0 }), linked);
  assert.match(await receive({ mid: 0 }), invalid);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM telegram_link_tokens").get()?.n, 0);
});

test("receipt failure rolls back the binding, and matching concurrent retries agree", async (t) => {
  const { sql, receive, hash, replies } = await setup(t);
  t.mock.method(console, "error", () => {});
  sql.exec("CREATE TRIGGER no_receipt BEFORE UPDATE ON telegram_link_tokens BEGIN SELECT RAISE(ABORT,'fixture'); END;");
  assert.doesNotMatch(await receive(), linked);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM telegram_links").get()?.n, 0);
  assert.equal(sql.prepare("SELECT token_hash FROM telegram_link_tokens").get()?.token_hash, hash);
  sql.exec("DROP TRIGGER no_receipt");
  await Promise.all([receive(), receive()]);
  assert.equal(replies.filter((s) => linked.test(s)).length, 2);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM telegram_links").get()?.n, 1);
});
