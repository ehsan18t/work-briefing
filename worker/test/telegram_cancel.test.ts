import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import worker from "../src/index.ts";
import { isAiCaptureArmed } from "../src/telegram.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function fixture(t: TestContext, enabled: boolean) {
  const { db, sql, settings } = workspace();
  await moneyWorker(t, db, sql);
  settings.notifications.telegram_auto_ai = enabled;
  const saved = JSON.stringify(settings);
  sql.prepare("UPDATE settings SET data_json = ? WHERE id = 1").run(saved);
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
  const response = { action: "chat", reply: "Parsed" };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (new URL(url).hostname === "generativelanguage.googleapis.com") {
      models.push(new URL(url).pathname);
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(response) }] } }] });
    }
    assert.equal(url, "https://api.telegram.org/botfixture/sendMessage");
    sent.push(JSON.parse(String(init.body)).text);
    return Response.json({ ok: true, result: { message_id: sent.length } });
  });
  let id = 0;
  async function receive(text: string) {
    const before = sent.length;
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
    assert.equal(sent.length, before + 1);
    assert.equal(sql.prepare("SELECT data_json FROM settings WHERE id = 1").get()?.data_json, saved);
    return sent.at(-1) ?? "";
  }
  return { receive, models, db };
}

for (const enabled of [true, false]) {
  test(`/cancel clears both temporary modes and explains Auto-AI ${enabled ? "on" : "off"}`, async (t) => {
    const { receive, models, db } = await fixture(t, enabled);
    const checkStatus = (reply: string) => {
      assert.match(
        reply,
        enabled ? /Auto-AI is on.*automatically sent to Gemini/ : /Auto-AI is off.*need \/ai or \/smart/,
      );
      assert.match(reply, /Settings → Telegram AI &amp; Money alerts → Auto-parse plain Telegram messages/);
    };
    const help = await receive("/help");
    checkStatus(help);
    assert.match(help, /\/cancel ends only that window/);
    assert.equal(models.length, 0);
    for (const cmd of ["/ai", "/smart"]) {
      const start = models.length;
      await receive(cmd);
      assert.equal(await isAiCaptureArmed(db), true);
      const reply = await receive("/cancel");
      assert.match(reply, /pending \/ai or \/smart window.*unchanged/);
      checkStatus(reply);
      assert.equal(await isAiCaptureArmed(db), false);
      assert.equal(models.length, start);
      const plain = await receive("Hello");
      if (enabled) {
        assert.equal(plain, "Parsed");
        assert.match(models[start] ?? "", /gemini-3\.5-flash-lite/);
      } else {
        assert.match(plain, /Auto-AI is off/);
      }
      assert.equal(models.length, start + Number(enabled));
      assert.equal(await receive(`${cmd} Hello`), "Parsed");
      assert.equal(models.length, start + Number(enabled) + 1);
      assert.match(models.at(-1) ?? "", cmd === "/smart" ? /gemini-3\.8-flash/ : /gemini-3\.5-flash-lite/);
    }
  });
}
