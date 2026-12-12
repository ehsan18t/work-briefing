import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMinor } from "../src/money.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

test("major strings accept signed decimals and Western or South Asian grouping without changing amount policy", () => {
  const parse = (value: unknown) => parseMinor(undefined, value, "amount");
  assert.equal(parse("  +.5  "), 50);
  assert.equal(parse("12."), 1200);
  assert.equal(parse("001.239"), parse(1.239));
  assert.equal(parse("123,456,789.09"), 12_345_678_909);
  assert.equal(parse("12,34,56,789.09"), 12_345_678_909);
  assert.equal(parse("1,000,000,000"), 100_000_000_000);
  assert.throws(() => parse("1,000,000,000.01"), /too large/);
  assert.throws(() => parse("-1.25"), /negative/);
  assert.equal(parseMinor(null, "-1.25", "amount", { allowNegative: true }), -125);
  assert.throws(() => parse("0"), /greater than zero/);
  assert.equal(parseMinor("", "0", "amount", { allowZero: true }), 0);
  assert.equal(parse(2e3), 200_000);
  assert.equal(parseMinor(123, "2e3", "amount"), 123);
  assert.throws(() => parseMinor("123", "1", "amount"), /must be an integer/);
});

test("REST and MCP reject non-decimal amounts and misplaced commas without ledger or audit writes", async (t) => {
  const { db, sql } = workspace();
  const { api, rpc, rest, mcp } = await moneyWorker(t, db, sql);
  const expense = { kind: "expense", merchant: "Lunch" };
  const western = await api("POST", "transactions", { ...expense, amount: "125,000.50" });
  const southAsian = await rpc("log_transaction", { ...expense, amount: "1,25,000.50" });
  assert.equal(western.transaction.amount_minor, 12_500_050);
  assert.equal(southAsian.transaction.amount_minor, 12_500_050);
  const snapshot = () => ({
    ledger: sql.prepare("SELECT * FROM money_transactions ORDER BY id").all(),
    audit: sql.prepare("SELECT * FROM money_audit_log ORDER BY id").all(),
  });
  const before = snapshot();
  for (const amount of [
    "0x10",
    "0b11",
    "0o12",
    "2e3",
    "1E-1",
    ",1",
    "1,",
    "1,,1",
    "1,00",
    "123,45,678",
    "1,234,56,789",
    "1.2,34",
    "1,.50",
    "1 000",
    "+ 1",
    ".",
    "1.2.3",
  ]) {
    const args = { ...expense, amount };
    const response = await rest("POST", "transactions", args);
    assert.equal(response.status, 422, amount);
    assert.equal((await response.json()).error, "invalid", amount);
    const result = await mcp("tools/call", { name: "log_transaction", arguments: args });
    assert.equal(result.isError, true, amount);
    assert.equal(JSON.parse(result.content[0].text).error, "invalid", amount);
  }
  assert.deepEqual(snapshot(), before);
});
