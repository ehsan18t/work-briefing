import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { listBills } from "../src/money_plan.ts";
import { processMoneyCronAlerts } from "../src/money_telegram.ts";
import type { InlineButton } from "../src/telegram.ts";
import { workspace } from "./money_fixture.ts";

function fixture(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  settings.notifications.money_bill_alerts = true;
  t.mock.method(Date, "now", () => Date.parse("2026-12-12T04:00:00Z"));
  const sent: { text: string; reply_markup: { inline_keyboard: InlineButton[][] } }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.telegram.org/botfixture/sendMessage");
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, result: { message_id: sent.length } });
  });
  const insert = sql.prepare(`INSERT INTO money_bills
    (id, name, status, next_due_date, next_soft_due_date, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'now', 'now')`);
  function bill(id: string, day: number, status = "active", soft: string | null = null, name = id) {
    insert.run(id, name, status, `2026-12-${day}`, soft);
  }
  const morning = () =>
    processMoneyCronAlerts(
      db,
      { TELEGRAM_BOT_TOKEN: "fixture" } as Env,
      "18",
      settings,
      "morning",
      "2026-12-12",
      new Set(),
    );
  return { bill, morning, sent, db, settings };
}

test("morning bills rank overdue trials before the limit and align actions with the first three deadlines", async (t) => {
  const { bill, morning, sent, db, settings } = fixture(t);
  bill("Soon", 13);
  bill("Later", 15);
  bill("Soft", 19, "active", "2026-12-11");
  bill("Today", 12);
  bill("Zulu", 11);
  bill("Alpha", 11);
  bill("Trial", 10, "trial");
  bill("Paused", 10, "paused");
  bill("Future", 25);
  assert.equal((await listBills(db, settings))[0]?.status, "active");
  await morning();
  await morning();
  assert.equal(sent.length, 1);
  const message = sent[0];
  assert.ok(message);
  assert.deepEqual(
    [...message.text.matchAll(/: <b>([^<]+)<\/b>/g)].map((m) => m[1]),
    ["Trial", "Alpha", "Zulu", "Today", "Soft", "Soon"],
  );
  assert.match(message.text, /Showing 6 of 7/);
  assert.deepEqual(
    message.reply_markup.inline_keyboard.map((row) => row.map((button) => button.callback_data)),
    ["Trial:2026-12-10", "Alpha:2026-12-11", "Zulu:2026-12-11"].map((key) =>
      ["pay", "snooze", "skip"].map((action) => `bill:${action}:${key}`),
    ),
  );
});

test("no bill digest for quiet days and no overflow notice for exactly six due bills", async (t) => {
  const { bill, morning, sent } = fixture(t);
  bill("Future", 25);
  await morning();
  assert.equal(sent.length, 0);
  for (let i = 0; i < 6; i++) bill(`BL-${i}`, 12, "active", null, `Bill ${i}${"&".repeat(110)}`);
  await morning();
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0]?.text ?? "", /Showing/);
  assert.equal(sent[0]?.text.match(/HARD DEADLINE TODAY/g)?.length, 6);
});
