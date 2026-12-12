import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_EXPENSE_CATEGORIES, DEFAULT_INCOME_SOURCES, ensureDefaultCategories } from "../src/money.ts";
import { getMoneySummary } from "../src/money_guard.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

const total = DEFAULT_EXPENSE_CATEGORIES.length + DEFAULT_INCOME_SOURCES.length;

test("REST and MCP repair missing defaults without replacing archived, renamed or custom categories", async (t) => {
  const { db, sql } = workspace();
  const { api, rpc } = await moneyWorker(t, db, sql);
  sql.exec(`INSERT INTO money_categories (id, name, kind, color, archived, created_at) VALUES
    ('CAT-E01', 'Meals', 'expense', 'purple', 1, 'old'),
    ('CAT-231', '  gRoCeRiEs ', 'expense', 'green', 1, 'old'),
    ('CAT-232', 'salary', 'income', 'blue', 0, 'old'),
    ('CAT-233', 'Stationery', 'expense', 'gray', 0, 'old')`);
  const originals = sql.prepare("SELECT * FROM money_categories WHERE created_at='old' ORDER BY id");
  const before = originals.all();
  for (const load of [
    () => api("GET", "categories"),
    () => api("GET", "summary"),
    () => rpc("get_money_summary", {}),
  ]) {
    sql.exec("DELETE FROM money_categories WHERE id = 'CAT-I02'");
    const { categories } = await load();
    assert.equal(categories.length, total + 1);
    assert.deepEqual(categories, await ensureDefaultCategories(db));
    assert.deepEqual(originals.all(), before);
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_categories WHERE name = 'Other'").get()?.n, 2);
    assert.equal(
      sql.prepare("SELECT COUNT(*) AS n FROM money_categories WHERE id IN ('CAT-I01','CAT-E02')").get()?.n,
      0,
    );
  }
});

test("concurrent first reads return the same ordered set and complete summaries need no additional calls", async (t) => {
  const { db, settings } = workspace();
  const [first, second] = await Promise.all([ensureDefaultCategories(db), ensureDefaultCategories(db)]);
  assert.equal(first.length, total);
  assert.deepEqual(second, first);
  const calls = t.mock.method(db, "tx");
  assert.deepEqual((await getMoneySummary(db, settings)).categories, first);
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(calls.mock.calls[0]?.arguments[2], "read");
});

test("seeding rechecks equivalent categories committed after the preloaded read", async () => {
  const { db, sql } = workspace();
  const preloaded = await db.all("SELECT * FROM money_categories");
  sql.exec(`INSERT INTO money_categories (id, name, kind, color, created_at)
    VALUES ('CAT-987', 'sAlArY', 'income', 'red', 'existing')`);
  const categories = await ensureDefaultCategories(db, preloaded);
  assert.equal(categories.length, total);
  assert.equal(
    categories.some((c) => c.id === "CAT-I01"),
    false,
  );
  assert.equal(categories.find((c) => c.id === "CAT-987")?.color, "red");
});

test("a failed seed rolls back every insert and retry fills the complete set", async () => {
  const { db, sql } = workspace();
  sql.exec(`CREATE TRIGGER stop_seed BEFORE INSERT ON money_categories WHEN new.id = 'CAT-I02'
    BEGIN SELECT RAISE(ABORT, 'seed failed'); END`);
  await assert.rejects(ensureDefaultCategories(db), /seed failed/);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_categories").get()?.n, 0);
  sql.exec("DROP TRIGGER stop_seed");
  assert.equal((await ensureDefaultCategories(db)).length, total);
});
