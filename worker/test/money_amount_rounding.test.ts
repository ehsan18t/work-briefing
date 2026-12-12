import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMinor } from "../src/money.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

test("major amounts round to nearest cent with exact ties toward positive infinity", () => {
  const signed = (amount: number | string) => parseMinor(null, amount, "balance", { allowNegative: true });
  for (const value of [1.005, "1.005", " +01.005000 "]) assert.equal(signed(value), 101);
  for (const value of [2.675, "2.675"]) assert.equal(signed(value), 268);
  for (const value of [-2.675, "-2.67500"]) assert.equal(signed(value), -267);
  assert.equal(signed("1.004999999999999999999"), 100);
  assert.equal(signed(1.0049999999999997), 100);
  assert.equal(signed("-1.005000000000000000001"), -101);
  assert.equal(signed("1,23,456.005"), 12_345_601);
  assert.equal(signed("-123,456.005"), -12_345_600);
  assert.equal(signed(".005"), 1);
});

test("amount policy applies after rounding, including exponent-rendered numbers", () => {
  const parse = (amount: number | string) => parseMinor(undefined, amount, "amount");
  assert.throws(() => parse("-1.005"), /cannot be negative/);
  assert.throws(() => parse("-.005"), /greater than zero/);
  assert.throws(() => parse(".0049999999999999999"), /greater than zero/);
  assert.equal(parseMinor("", "-.005", "balance", { allowZero: true }), -0);
  assert.equal(parseMinor(null, 1.005e-7, "fee", { allowZero: true }), 0);
  assert.equal(parseMinor(null, -Number.MIN_VALUE, "fee", { allowZero: true }), -0);
  assert.throws(() => parse(1.005e21), /too large/);
  assert.equal(parse("999,999,999.995"), 100_000_000_000);
  assert.equal(parse("1000000000.0049999999999999"), 100_000_000_000);
  assert.throws(() => parse("1000000000.005"), /too large/);
  assert.equal(parseMinor(null, "-1000000000.005", "balance", { allowNegative: true }), -100_000_000_000);
  assert.equal(parseMinor(100, "1.005", "amount"), 100);
});

test("REST and MCP persist the same cents for a decimal string and JSON number", async (t) => {
  const { db, sql } = workspace();
  const { api, rpc } = await moneyWorker(t, db, sql);
  const expense = { kind: "expense", merchant: "Lunch" };
  const rest = await api("POST", "transactions", { ...expense, amount: "1.005" });
  const mcp = await rpc("log_transaction", { ...expense, amount: 1.005 });
  for (const { transaction } of [rest, mcp]) {
    assert.equal(transaction.amount_minor, 101);
    assert.equal(
      sql.prepare("SELECT amount_minor FROM money_transactions WHERE id=?").get(transaction.id)?.amount_minor,
      101,
    );
  }
});
