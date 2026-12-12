import assert from "node:assert/strict";
import { test } from "node:test";
import { exportTransactionsCsv, searchTransactions, streamTransactionsCsv } from "../src/money.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

const header = "id,occurred_on,budget_month,kind,amount,fee,currency,account,to_account,category,merchant,tags,note";

function ledger() {
  const fixture = workspace();
  fixture.sql.exec(`
    INSERT INTO money_accounts(id,name,type,archived,created_at,updated_at)
    VALUES ('AC-1','Old Wallet','cash',1,'now','now');
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<2503)
    INSERT INTO money_transactions(id,kind,amount_minor,account_id,merchant,tags_json,occurred_on,budget_month,created_at,updated_at,deleted_at)
    SELECT printf('TX-%04d',n),'expense',123,'AC-1','Cafe','["#meal"]',
           CASE WHEN n%4=0 THEN '2026-12-01' ELSE '2026-12-02' END,'2026-12',
           CASE WHEN n%3=0 THEN '09:00' ELSE '10:00' END,'now',CASE WHEN n=871 THEN 'now' END FROM seq;
  `);
  return fixture;
}

test("CSV attachment exports all matches in ledger order while lists remain capped", async (t) => {
  const { db, sql } = ledger();
  const { rest } = await moneyWorker(t, db, sql);
  const response = await rest("GET", "export.csv?q=wallet&tag=meal&month=2026-12&account=AC-1&kind=expense&limit=1");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(response.headers.get("content-disposition"), 'attachment; filename="money-transactions.csv"');
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = await response.text();
  const expected = sql
    .prepare(
      "SELECT id,occurred_on FROM money_transactions WHERE deleted_at IS NULL ORDER BY occurred_on DESC,created_at DESC,id DESC",
    )
    .all();
  assert.equal(expected.length, 2502);
  assert.equal(
    text,
    [
      header,
      ...expected.map(
        (row) => `${row.id},${row.occurred_on},2026-12,expense,1.23,0.00,BDT,Old Wallet,,Other,Cafe,#meal,`,
      ),
    ].join("\n"),
  );
  assert.equal(await exportTransactionsCsv(db, { limit: 1 }), text);
  const list = await searchTransactions(db, { limit: 9999 });
  assert.equal(list.count, 2000);
  assert.equal(list.total_minor, 246000);
  assert.equal((await searchTransactions(db)).count, 100);
  assert.equal(await exportTransactionsCsv(db, { account: "unknown" }), header);
});

test("SQL candidates rejected by exact q and tag filters do not hide older rows", async (t) => {
  const { db, sql } = ledger();
  const { rest } = await moneyWorker(t, db, sql);
  // '[' matches JSON syntax in every raw row, but only one in-range displayed merchant.
  sql.exec(`UPDATE money_transactions SET merchant='[Cafe]',note='=1+2' WHERE id IN ('TX-0001','TX-0012');
    UPDATE money_transactions SET tags_json='["#meal"]' || 'invalid',merchant='[Cafe]' WHERE id='TX-0024';`);
  const response = await rest("GET", "export.csv?q=%5B&tag=meal&since=2026-12-01&until=2026-12-01");
  assert.equal(
    await response.text(),
    `${header}\nTX-0012,2026-12-01,2026-12,expense,1.23,0.00,BDT,Old Wallet,,Other,[Cafe],#meal,'=1+2`,
  );
  assert.equal((await exportTransactionsCsv(db, { q: "[" })).split("\n").length, 4);
});

test("a later query failure rejects the download rather than returning a partial CSV", async () => {
  const { db, sql } = ledger();
  const stream = await streamTransactionsCsv(db);
  sql.close();
  await assert.rejects(new Response(stream).text(), /not open|closed/i);
});

test("cancelling during a sparse pull stops after the in-flight SQL page", async () => {
  const { db, sql } = ledger();
  // Only the newest transaction matches outside JSON syntax. The next raw page filters to zero.
  sql.exec("UPDATE money_transactions SET merchant='[Cafe]' WHERE id='TX-2503'");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const all = db.all.bind(db);
  let pages = 0;
  db.all = async (query, args) => {
    if (query.includes("SELECT * FROM money_transactions") && ++pages === 2) {
      started.resolve();
      await release.promise;
    }
    return all(query, args);
  };
  const reader = (await streamTransactionsCsv(db, { q: "[" })).getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /TX-2503/);
  const pending = reader.read();
  await started.promise;
  const cancelled = reader.cancel();
  release.resolve();
  await cancelled;
  assert.equal((await pending).done, true);
  assert.equal(pages, 2);
});
