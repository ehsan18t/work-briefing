import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../src/crypto.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

test("MCP batches keep successful replies and isolate unexpected application errors by ID", async (t) => {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  const many = db.many;
  let failures = 0;
  db.many = async (statements) => {
    if (statements.some(({ sql }) => sql.includes("FROM runs ORDER BY"))) {
      failures++;
      throw new Error("Synthetic run history unavailable");
    }
    return many(statements);
  };
  const { request } = await moneyWorker(t, db, sql);
  const key = `wbb_${crypto.randomUUID()}`;
  sql.prepare("UPDATE users SET bot_key_hash = ? WHERE id = 'owner'").run(await sha256(key));
  const batch = (messages: object[]) =>
    request(
      new Request("https://app.invalid/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(messages),
      }),
    );
  const status = { jsonrpc: "2.0", method: "tools/call", params: { name: "get_refresh_status" } };
  const res = await batch([
    { jsonrpc: "2.0", id: "before", method: "ping" },
    { ...status, id: 0 },
    status,
    { ...status, id: "normal", params: { name: "unknown_tool" } },
    { ...status, id: "last-run" },
    { ...status, id: "after", params: { name: "get_notification_settings" } },
  ]);
  assert.equal(res.status, 200);
  const replies = await res.json();
  assert.equal(replies.length, 5);
  assert.deepEqual(replies[0], { jsonrpc: "2.0", id: "before", result: {} });
  const error = { code: -32603, message: "Internal error" };
  assert.deepEqual(replies[1], { jsonrpc: "2.0", id: 0, error });
  assert.equal(replies[2].id, "normal");
  assert.equal(replies[2].result.isError, true);
  assert.equal(JSON.parse(replies[2].result.content[0].text).error, "unknown_tool");
  assert.deepEqual(replies[3], { jsonrpc: "2.0", id: "last-run", error });
  assert.equal(replies[4].id, "after");
  assert.equal(replies[4].result.structuredContent.timezone, "Asia/Dhaka");

  const silent = await batch([status, { jsonrpc: "2.0", method: "notifications/initialized" }]);
  assert.equal(silent.status, 202);
  assert.equal(await silent.text(), "");
  assert.equal(failures, 2);
});
