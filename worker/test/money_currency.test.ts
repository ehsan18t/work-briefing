// Single supported unit, through the same Settings and Money entry points as the website and MCP.
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { Settings } from "../../shared/types.ts";
import { Db, type Stmt } from "../src/db.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function app(t: TestContext, legacy?: (sql: DatabaseSync) => void, throughVersion = 14) {
  const { db, sql } = workspace(undefined, { seedV13: legacy, throughVersion });
  const client = await moneyWorker(t, db, sql);
  function settings(method = "GET", data?: { version: number; settings: Settings }) {
    return client.request(
      new Request("https://app.invalid/api/settings", {
        method,
        headers: {
          Cookie: `wb_session=${client.session}`,
          "Content-Type": "application/json",
          "X-Requested-With": "briefing",
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      }),
    );
  }
  async function current(): Promise<{ version: number; settings: Settings }> {
    const res = await settings();
    assert.equal(res.status, 200);
    return res.json();
  }
  async function put(currency: string, target = 0, name = "Synthetic") {
    const saved = await current();
    saved.settings.money.currency = currency;
    saved.settings.money.default_monthly_savings_minor = target;
    saved.settings.user.name = name;
    return settings("PUT", saved);
  }
  const document = () => sql.prepare("SELECT version, data_json, updated_at FROM settings").get();
  return { ...client, current, settings, put, document, db, sql };
}

async function status(res: Response, n: number, error?: string) {
  const data = await res.json();
  assert.equal(res.status, n, JSON.stringify(data));
  if (error) {
    assert.equal(data.error, error);
    assert.ok(data.message);
  }
  return data;
}

test("Settings selects the first unit with category seeds, and refuses a partial change once value exists", async (t) => {
  const a = await app(t);
  const original = a.document();
  // This fixture starts with a non-zero default target and no monetary rows.
  await status(await a.put("USD", 0, "Must not persist"), 422, "money_currency_locked");
  assert.deepEqual(a.document(), original);
  await status(await a.put("BDT"), 200);
  await a.api("GET", "categories"); // visiting Money isn't a financial write
  await a.api("POST", "categories", { name: "Stationery", kind: "expense" });
  const usd = await status(await a.put("usd", 2500), 200);
  assert.equal(usd.settings.money.currency, "USD");
  const acc = await a.rpc("save_account", { name: "Wallet", type: "cash", opening_balance_minor: 1875 });
  assert.equal(acc.account.currency, "USD");
  assert.equal((await a.api("GET", "summary")).locations.cash_minor, 1875);
  const saved = a.document();
  await status(await a.put("BDT", 0, "Not committed"), 422, "money_currency_locked");
  assert.deepEqual(a.document(), saved);
  await status(await a.put("USD", 1000, "Allowed"), 200);
  const stale = await a.settings("PUT", usd);
  await status(stale, 409, "conflict");
  const notice = await a.rpc("update_notification_settings", { quiet_start: "21:45" });
  assert.ok(notice);
  assert.equal((await a.current()).settings.money.currency, "USD");
});

const firstWrites = [
  ["save_account", { name: "Cash", type: "cash", opening_balance_minor: 0 }],
  ["log_transaction", { kind: "income", amount_minor: 290, merchant: "Gift" }],
  ["save_bill", { name: "Rent", expected_amount_minor: 3100, due_day: 1 }],
  ["plan_expense", { title: "School fees", estimated_minor: 4100 }],
  ["record_iou", { person: "Alex", direction: "i_owe", is_preexisting: true, amount_minor: 5100 }],
  ["save_savings_goal", { name: "Travel", target_minor: 6100 }],
  ["set_budget", { category: "Other", limit_minor: 7100 }],
  ["set_monthly_savings_target", { month: "2026-12", target_minor: 8100 }],
] as const;

test("each independent first monetary family locks Settings, without needing a posted transaction", async (t) => {
  for (const [tool, args] of firstWrites)
    await t.test(tool, async (t) => {
      const a = await app(t);
      await status(await a.put("BDT"), 200);
      await a.rpc(tool, args);
      const before = a.document();
      await status(await a.put("USD"), 422, "money_currency_locked");
      assert.deepEqual(a.document(), before);
    });
});

function interleave(t: TestContext, db: Db, waitFor: (stmts: readonly Stmt[]) => boolean) {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let once = true;
  async function pause(stmts: readonly Stmt[]) {
    if (once && waitFor(stmts)) {
      once = false;
      entered.resolve();
      await resume.promise;
    }
  }
  t.mock.method(Db.prototype, "tx", async (stmts: readonly Stmt[], guard?: Stmt, mode?: "read" | "write") => {
    await pause(stmts);
    return db.tx(stmts, guard, mode);
  });
  t.mock.method(Db.prototype, "many", async (stmts: readonly Stmt[]) => {
    await pause(stmts);
    return db.many(stmts);
  });
  return { paused: entered.promise, resume: () => resume.resolve() };
}

test("Settings and the first account, explicit target, or amount-bearing task are ordered at the write", async (t) => {
  for (const [path, table, method, input] of [
    ["accounts", "money_accounts", "POST", { name: "Wallet", type: "cash", opening_balance_minor: 3950 }],
    ["monthly-target", "money_monthly_targets", "PUT", { month: "2026-12", target_minor: 3950 }],
    [
      "planned",
      "tasks",
      "POST",
      { title: "Train fare", estimated_minor: 3950, create_task: true, create_reminder_at: "2026-12-29 09:00" },
    ],
  ] as const) {
    for (const first of ["settings", "money"])
      await t.test(`${first} first: ${path}`, async (t) => {
        const a = await app(t);
        await status(await a.put("BDT"), 200);
        const when = interleave(t, a.db, (stmts) =>
          stmts.some((s) =>
            (first === "settings" ? new RegExp(`INSERT INTO ${table}\\b`, "i") : /INSERT INTO settings\(/i).test(s.sql),
          ),
        );
        const money = () => a.rest(method, path, input);
        if (first === "settings") {
          const stale = money();
          await when.paused;
          await status(await a.put("USD"), 200);
          when.resume();
          await status(await stale, 422, "money_currency_changed");
          assert.equal(a.sql.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);
          assert.equal(a.sql.prepare("SELECT count(*) AS n FROM reminders").get()?.n, 0);
        } else {
          const change = a.put("USD");
          await when.paused;
          const added = await money();
          assert.ok(added.ok, await added.clone().text());
          when.resume();
          await status(await change, 422, "money_currency_locked");
          assert.equal((await a.current()).settings.money.currency, "BDT");
        }
      });
  }
});

test("stale summary and forecast never describe a new USD ledger as BDT", async (t) => {
  for (const name of ["get_money_summary", "get_cashflow_forecast"])
    await t.test(name, async (t) => {
      const a = await app(t);
      await status(await a.put("BDT"), 200);
      const when = interleave(t, a.db, (stmts) => stmts.some((s) => s.sql.includes("FROM money_bills")));
      const read = a.mcp("tools/call", { name, arguments: {} });
      await when.paused;
      await status(await a.put("USD"), 200);
      await a.api("POST", "accounts", { type: "cash", name: "USD wallet", opening_balance_minor: 12345 });
      when.resume();
      const result = await read;
      assert.equal(result.isError, true);
      assert.equal(JSON.parse(result.content[0].text).error, "money_currency_changed");
      const fresh = await a.rpc("get_money_summary", {});
      assert.equal(fresh.currency, "USD");
      assert.equal(fresh.locations.cash_minor, 12345);
    });
});

test("migration leaves mixed, untyped, and healthy historical amounts intact", async (t) => {
  await t.test(
    "mixed rows preserve individual export units, never become a combined balance or new deposit",
    async (t) => {
      const a = await app(t, (sql) => {
        const row = sql.prepare(
          "INSERT INTO money_transactions(id,kind,amount_minor,currency,occurred_on,budget_month,created_at,updated_at) VALUES(?,'income',?,?,'2026-12-01','2026-12','x','x')",
        );
        row.run("TX-0001", 1000, "BDT");
        row.run("TX-0002", 2000, "USD");
      });
      const before = a.sql.prepare("SELECT * FROM money_transactions ORDER BY id").all();
      await status(await a.rest("GET", "summary"), 422, "money_currency_unverified");
      await status(await a.rest("GET", "transactions"), 422, "money_currency_unverified");
      await status(
        await a.rest("POST", "transactions", { kind: "income", amount_minor: 300 }),
        422,
        "money_currency_unverified",
      );
      const csv = await (await a.rest("GET", "export.csv")).text();
      assert.match(csv, /BDT/);
      assert.match(csv, /USD/);
      const originalDefault = (await a.current()).settings.money.default_monthly_savings_minor;
      await status(await a.put("BDT", originalDefault, "Unrelated edit"), 200);
      const saved = a.document();
      await status(await a.put("BDT", 430), 422, "money_currency_unverified");
      assert.deepEqual(a.document(), saved);
      await status(await a.put("USD"), 422, "money_currency_locked");
      assert.deepEqual(a.sql.prepare("SELECT * FROM money_transactions ORDER BY id").all(), before);
    },
  );
  await t.test("an old target has no provable unit; unaffected months remain useful", async (t) => {
    const a = await app(t, (sql) =>
      sql.exec(
        "INSERT INTO money_monthly_targets(month,savings_target_minor,updated_at) VALUES('2026-11',5230,'original')",
      ),
    );
    const original = a.sql.prepare("SELECT * FROM money_monthly_targets").get();
    assert.equal(original?.currency, null);
    await status(await a.rest("GET", "summary?month=2026-11"), 422, "money_currency_target_unverified");
    assert.equal((await a.api("GET", "summary?month=2026-12")).currency, "BDT");
    await status(
      await a.rest("PUT", "monthly-target", { month: "2026-11", target_minor: 5230 }),
      422,
      "money_currency_target_unverified",
    );
    assert.deepEqual(a.sql.prepare("SELECT * FROM money_monthly_targets").get(), original);
  });
  await t.test("consistent typed history remains readable and accepts normal writes", async (t) => {
    const a = await app(t, (sql) =>
      sql.exec(
        "INSERT INTO money_accounts(id,name,type,currency,opening_balance_minor,created_at,updated_at) VALUES('ACC-001','Legacy','cash','BDT',2460,'old','old')",
      ),
    );
    assert.equal((await a.api("GET", "summary")).locations.cash_minor, 2460);
    await status(await a.rest("PUT", "monthly-target", { month: "2027-01", target_minor: 1210 }), 200);
    assert.deepEqual(
      { ...a.sql.prepare("SELECT savings_target_minor,currency FROM money_monthly_targets").get() },
      { savings_target_minor: 1210, currency: "BDT" },
    );
  });
});

test("a new full-settings writer on a 0013 database fails before it can relabel old amounts", async (t) => {
  const a = await app(t, undefined, 13);
  const settings = a.document();
  await status(await a.put("USD"), 503, "money_migration_required");
  assert.deepEqual(a.document(), settings);
  assert.equal((await a.current()).settings.money.currency, "BDT");
  await a.rpc("update_notification_settings", { quiet_start: "22:15" });
  assert.equal((await a.current()).settings.money.currency, "BDT");
});
