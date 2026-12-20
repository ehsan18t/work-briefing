import assert from "node:assert/strict";
import { test } from "node:test";
import { moneyWorker, workspace } from "../../../../worker/test/money_fixture.ts";
import { ApiError, api, bindAccount } from "../../api.ts";
import { latestWithSyncReceipt, syncOnlyFeedback } from "../../pages/today/syncOnlyFeedback.ts";

const run = { id: "fixture", ai_mode: "sources_only", state: "queued", created_at: "2026-01-01T00:00:00+00:00" };
const receipt = { created: true, run };
const cases = [
  ["queued", receipt, 202, null],
  ["already active", { ...receipt, created: false }, 202, null],
  ["runner needs update", { ...receipt, run: { ...run, state: "needs_update" } }, 202, null],
  ["old worker", { error: "not_found" }, 404, ApiError],
  ["workspace too old", { error: "workspace_update" }, 409, ApiError],
  ["rejected request", { error: "invalid" }, 422, ApiError],
  ["another scope", { error: "active_run_conflict" }, 409, ApiError],
  ["legacy receipt", { ...receipt, run: { ...run, ai_mode: "legacy" } }, 202, Error],
  ["missing mode", { ...receipt, run: { id: "fixture", state: "queued" } }, 202, Error],
  ["unknown state", { ...receipt, run: { ...run, state: "unexpected" } }, 202, Error],
  ["non-ISO timestamp", { ...receipt, run: { ...run, created_at: "0" } }, 202, Error],
  ["invalid timestamp", { ...receipt, run: { ...run, created_at: "2026-15-41T00:00:00+00:00" } }, 202, Error],
  ["day rollover", { ...receipt, run: { ...run, created_at: "2026-02-29T00:00:00+00:00" } }, 202, Error],
  ["hour rollover", { ...receipt, run: { ...run, created_at: "2026-01-01T24:00:00+00:00" } }, 202, Error],
  ["noncanonical Z", { ...receipt, run: { ...run, created_at: "2026-01-01T00:00:00Z" } }, 202, Error],
  ["equivalent non-UTC offset", { ...receipt, run: { ...run, created_at: "2026-01-01T01:00:00+01:00" } }, 202, Error],
  ["invalid ID", { ...receipt, run: { ...run, id: 7 } }, 202, Error],
  ["invalid receipt", {}, 202, Error],
];

for (const [name, response, status, error] of cases) {
  test(`Sync only: ${name} never redirects or sends another write`, async (t) => {
    const writes = [];
    t.mock.method(globalThis, "fetch", (url, init) => {
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.headers["X-Briefing-Account"], "owner@example.invalid");
      assert.equal(init.headers["X-Requested-With"], "briefing");
      assert.equal(init.redirect, "error");
      writes.push([init.method, url, JSON.parse(init.body)]);
      return Response.json(response, { status });
    });
    bindAccount("owner@example.invalid");
    try {
      // Surplus caller input must not reach the wire, even from untyped JavaScript.
      const result = api.syncOnly({ provider: "ignored", preset_id: "ignored", backfill_days: 90 });
      if (error) await assert.rejects(result, error);
      else assert.deepEqual(await result, response);
      assert.deepEqual(writes, [["POST", "/api/runs/sync-only", {}]]);
    } finally {
      bindAccount("");
    }
  });
}

test("Sync only accepts real authenticated Worker receipts for both creation and reuse", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-02-28T23:59:59.555Z") });
  const { db, sql } = workspace();
  t.after(() => sql.close());
  const { request, session } = await moneyWorker(t, db, sql);
  const transport = t.mock.method(globalThis, "fetch", (path, init) => {
    assert.equal(path, "/api/runs/sync-only"); // Unrelated or outbound network never reaches a transport.
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), {});
    const headers = new Headers(init.headers);
    headers.set("Cookie", `wb_session=${session}`);
    return request(new Request(`https://app.invalid${path}`, { ...init, headers }));
  });
  bindAccount("owner@example.invalid");
  try {
    const { run, created } = await api.syncOnly();
    assert.equal(created, true);
    assert.equal(run.ai_mode, "sources_only");
    assert.equal(run.state, "queued");
    assert.equal(run.created_at, "2026-02-28T23:59:59+00:00");
    assert.equal(transport.mock.callCount(), 1);
    const reused = await api.syncOnly();
    assert.equal(reused.created, false);
    assert.equal(reused.run.id, run.id);
    assert.equal(reused.run.created_at, run.created_at);
    assert.equal(sql.prepare("SELECT count(*) AS n FROM runs WHERE ai_mode = 'sources_only'").get().n, 1);
    assert.equal(transport.mock.callCount(), 2);
  } finally {
    bindAccount("");
  }
});

test("Sync only: show specific errors without leaking server text; history supersedes a stale receipt", () => {
  for (const [status, code, label] of [
    [404, "not_found", /unavailable on this version/],
    [409, "active_run_conflict", /a different refresh was active/],
    [409, "workspace_update", /Update this workspace/],
    [422, "invalid", /Could not confirm/],
    [500, "unknown", /Could not confirm/],
  ]) {
    const notice = syncOnlyFeedback(new ApiError(status, code, "sensitive message", {}), undefined, null);
    assert.equal(notice.alert, true);
    assert.match(notice.text, label);
    assert(!notice.text.includes("sensitive message"));
  }
  const update = { ...run, state: "needs_update" };
  assert.match(syncOnlyFeedback(null, receipt, update).text, /runner update/);
  assert.match(syncOnlyFeedback(null, undefined, update).text, /runner update/);
  assert.equal(syncOnlyFeedback(null, undefined, { ...update, ai_mode: "legacy" }), null);
  assert.equal(syncOnlyFeedback(null, receipt, { ...run, id: "new", created_at: "2026-02-01" }), null);
  assert.match(syncOnlyFeedback(null, { ...receipt, created: false }, null).text, /already active/);
});

test("a terminal Sync only receipt cannot be undone by cached active history", () => {
  const stale = { ...run, state: "running" };
  for (const [state, label] of [
    ["needs_update", /runner update/],
    ["cancelled", /was cancelled/],
    ["failed", /did not finish/],
  ]) {
    const terminal = { ...run, state };
    assert.equal(latestWithSyncReceipt(stale, terminal), terminal);
    assert.match(syncOnlyFeedback(null, { ...receipt, run: terminal }, stale).text, label);
  }
  const earlier = { ...run, id: "old", ai_mode: "legacy", state: "succeeded", created_at: "2025-12-31T00:00:00Z" };
  const terminal = { ...run, state: "needs_update" };
  assert.equal(latestWithSyncReceipt(earlier, terminal), terminal);
  const later = { ...earlier, created_at: "2026-01-02T00:00:00Z" };
  const sameInstant = { ...earlier, created_at: "2026-01-01T00:00:00.000Z" };
  assert.equal(latestWithSyncReceipt(later, terminal), later);
  assert.equal(latestWithSyncReceipt(sameInstant, terminal), sameInstant);
  // With no history an active receipt never locks controls or stops history recovery.
  assert.equal(latestWithSyncReceipt(null, run), null);
  assert.match(syncOnlyFeedback(null, receipt, null).text, /request accepted/);
});

test("a newer protected result replaces a stale receipt, and an unrelated legacy result does not", () => {
  const newer = { ...run, id: "new", created_at: "2026-02-01T00:00:00Z", state: "cancelled" };
  assert.match(syncOnlyFeedback(null, receipt, newer).text, /was cancelled/);
  assert.equal(syncOnlyFeedback(null, receipt, { ...newer, ai_mode: "legacy" }), null);
});

test("409 conflict does not assert present activity or adopt an unrelated success", () => {
  const conflict = new ApiError(409, "active_run_conflict", "untrusted", {});
  for (const state of ["running", "cancelled", "succeeded"]) {
    const notice = syncOnlyFeedback(conflict, undefined, { ...run, id: "different", state });
    assert.equal(notice.alert, true);
    assert.match(notice.text, /did not start.*was active/);
    assert(!notice.text.includes("finished"));
  }
});

test("legacy Refresh remains a separate explicit request", async (t) => {
  const writes = [];
  t.mock.method(globalThis, "fetch", (url, init) => {
    writes.push([init.method, url, JSON.parse(init.body)]);
    return Response.json({});
  });
  await api.refresh();
  assert.deepEqual(writes, [["POST", "/api/runs", { debug: false, backfill_days: 0 }]]);
});
