import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { AI_STAGES } from "../../shared/ai.ts";
import type { AiSettingsResponse } from "../../shared/ai_settings_api.ts";
import { providerLabels, supportedCatalog } from "../../web/src/features/ai/editorOptions.ts";
import { b64url, sha256 } from "../src/crypto.ts";
import worker from "../src/index.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function fixture(t: TestContext) {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  const { session } = await moneyWorker(t, db, sql);
  const bob = crypto.randomUUID();
  sql
    .prepare(
      "INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('bob','bob@example.invalid','local-b','https://workspace.invalid','now')",
    )
    .run();
  sql
    .prepare("INSERT INTO sessions(hash,user_id,created_at,expires_at) VALUES(?,'bob','now','9999-01-01')")
    .run(await sha256(bob));
  const env = {
    CONTROL_DB_URL: "https://control.invalid",
    TURSO_GROUP_TOKEN: "fixture",
    APP_KEY: b64url(crypto.getRandomValues(new Uint8Array(32))),
  } as Env;
  const aiKey = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const send = (method: string, path: string, data?: unknown, extra?: Record<string, string>) =>
    worker.fetch(
      new Request(`https://app.invalid/api/ai/${path}`, {
        method,
        headers: {
          Cookie: `wb_session=${session}`,
          "Content-Type": "application/json",
          "X-Requested-With": "briefing",
          ...extra,
        },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      }),
      env,
      {} as ExecutionContext,
    );
  const ok = async (method: string, path: string, data?: unknown, extra?: Record<string, string>) => {
    const res = await send(method, path, data, extra);
    assert.ok(res.ok, await res.clone().text());
    assert.match(res.headers.get("Cache-Control") ?? "", /no-store/);
    return res.json();
  };
  const get = async (extra?: Record<string, string>) =>
    (await ok("GET", "settings", undefined, extra)) as AiSettingsResponse;
  const draft = {
    name: "Synthetic",
    provider: "opencode_console",
    model: "deepseek-v4.1-flash",
    protocol: "chat_completions",
    key: "fixture-write-only",
    enabled: true,
    account_id: null,
  };
  function provisionKey() {
    env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY = aiKey;
  }
  return { env, get, send, ok, provisionKey, sql, draft, bob: { Cookie: `wb_session=${bob}` } };
}
test("default AI settings are private, with credential writes guarded by the vault secret and session, account and CSRF checks", async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await f.get()).capabilities, { key_write: false, runtime: false });
  assert.deepEqual((await f.get()).settings.connections, []);
  assert.equal((await f.send("GET", "settings", undefined, { Cookie: "" })).status, 401);
  assert.equal((await f.send("POST", "connections", { draft: f.draft })).status, 503);
  Object.assign(f.env, { AI_SETTINGS_KEY_V1: b64url(crypto.getRandomValues(new Uint8Array(32))) });
  assert.deepEqual((await f.get()).capabilities, { key_write: false, runtime: false });
  assert.equal((await f.send("POST", "connections", { draft: f.draft })).status, 503);
  Reflect.deleteProperty(f.env, "AI_SETTINGS_KEY_V1");
  f.provisionKey();
  const p = { draft: f.draft };
  for (const [headers, status] of [
    [{ Cookie: "", Authorization: "Bearer fixture-only" }, 401],
    [{ "X-Requested-With": "" }, 403],
    [{ "X-Briefing-Account": "other@example.invalid" }, 409],
  ] as const)
    assert.equal((await f.send("POST", "connections", p, headers)).status, status);
  for (const path of ["settings/export", "run", "connections/test", "grants", "usage"])
    assert.equal((await f.send("POST", path, p)).status, 404);
  assert.equal((await f.send("POST", "connections", { ...p, user_id: "bob" })).status, 400);
  assert.deepEqual((await f.get()).settings.connections, []);
});
test("configuration lists six editor choices across five providers without a key, grant or fallback order", async (t) => {
  const f = await fixture(t);
  const { capabilities, catalog, settings } = await f.get();
  assert.deepEqual(capabilities, { key_write: false, runtime: false });
  assert.deepEqual(settings.presets, []);
  assert.deepEqual(settings.bindings, []);
  assert.deepEqual(supportedCatalog(catalog), catalog);
  // Compare membership, not display order: only a saved preset defines fallback priority.
  assert.deepEqual(catalog.map(({ provider, protocol, model }) => `${provider}/${protocol}/${model}`).sort(), [
    "cloudflare/chat_completions/@cf/meta/llama-3.1-8b-instruct",
    "deepseek/chat_completions/deepseek-flash",
    "gemini/chat_completions/gemini-helium",
    "gemini/generate_content/gemini-helium",
    "opencode_console/chat_completions/deepseek-v4.1-flash",
    "xai/responses/grok-4.7",
  ]);
  assert.equal(providerLabels.opencode_console, "OpenCode Console (metered, not Go)");
});
test("synthetic settings-only HTTP round trip: explicit ordered presets, independent credentials, guarded writes and distinct task contexts", async (t) => {
  const f = await fixture(t);
  f.provisionKey();
  // A leftover text binding has no effect on this Worker.
  Object.assign(f.env, { AI_SETTINGS_CONFIG: "disabled" });
  const a = await f.ok("POST", "connections", { draft: f.draft }),
    b = await f.ok("POST", "connections", { draft: f.draft });
  assert.notEqual(a.id, b.id);
  const fresh = await f.get();
  assert.equal(fresh.capabilities.runtime, false);
  assert.equal(fresh.settings?.bindings.length, 0);
  let geminiId: string | undefined;
  for (const route of fresh.catalog) {
    const draft = { ...f.draft, ...route, account_id: route.provider === "cloudflare" ? "0".repeat(32) : null };
    const created = await f.send("POST", "connections", { draft });
    assert.equal(created.status, 201);
    if (route.protocol === "generate_content") geminiId = (await created.json()).id;
  }
  assert.equal((await f.send("POST", "connections", { draft: { ...f.draft, model: "not-in-catalog" } })).status, 400);
  assert.ok(geminiId);
  const chosen = [b.id, geminiId, a.id];
  const r = await f.ok("POST", "presets", { draft: { name: "My order", connection_ids: chosen } });
  await f.ok("PUT", "bindings/interactive", {
    changes: AI_STAGES.map((stage) => ({ stage, preset_id: r.id, expected_revision: 0 })),
  });
  let s = (await f.get()).settings;
  assert(s);
  assert.deepEqual(s.presets[0]?.connection_ids, chosen);
  assert.deepEqual(
    s.bindings.map((x) => x.context),
    Array(3).fill("interactive"),
  );
  for (const table of ["ai_runtime_grants", "ai_runtime_approvals", "ai_runtime_attempts"])
    assert.equal(f.sql.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);
  assert(!JSON.stringify(s).includes(f.draft.key));
  assert(s.connections.every((c) => c.key_set && !("key" in c) && !("ciphertext" in c)));
  assert.deepEqual((await f.get(f.bob)).settings?.connections, []);
  assert.equal(
    (
      await f.send(
        "PATCH",
        `presets/${r.id}`,
        { expected_revision: 1, draft: { name: "changed", connection_ids: [] } },
        f.bob,
      )
    ).status,
    404,
  );
  await f.ok("PATCH", `presets/${r.id}`, {
    expected_revision: 1,
    draft: { name: "Sorted", connection_ids: [a.id, b.id] },
  });
  assert.equal(
    (await f.send("PATCH", `presets/${r.id}`, { expected_revision: 1, draft: { name: "stale", connection_ids: [] } }))
      .status,
    409,
  );
  const edit = { ...f.draft, key: "replacement-fixture" };
  await f.ok("PATCH", `connections/${a.id}`, { expected_revision: 1, draft: edit });
  assert.equal(
    (await f.send("DELETE", `connections/${a.id}`, { expected_revision: 2, settings_revision: s.settings_revision }))
      .status,
    409,
  );
  s = (await f.get()).settings;
  assert(s);
  assert(!JSON.stringify(s).includes(edit.key));
  assert.equal(s.connections.find((c) => c.id === a.id)?.credential_revision, 2);
  await f.ok("DELETE", `connections/${a.id}`, { expected_revision: 2, settings_revision: s.settings_revision });
  assert.equal((await f.get()).settings?.connections.find((c) => c.id === a.id)?.key_set, false);
});
test("preset-only preferences and revocation do not require the vault secret, write a credential, or activate a provider", async (t) => {
  const f = await fixture(t);
  const p = await f.ok("POST", "presets", { draft: { name: "Draft", connection_ids: [] } });
  const binding = (preset_id: string | null, expected_revision: number) => ({
    changes: [{ stage: AI_STAGES[0], preset_id, expected_revision }],
  });
  assert.equal((await f.send("PUT", "bindings/interactive", binding(p.id, 0))).status, 400);
  assert.equal(
    (await f.send("POST", "presets", { draft: { name: "Draft", connection_ids: [] } }, { "X-Requested-With": "" }))
      .status,
    403,
  );
  f.provisionKey();
  const a = await f.ok("POST", "connections", { draft: f.draft });
  for (const bad of ["", "bad", f.env.APP_KEY]) {
    f.env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY = bad;
    assert.deepEqual((await f.get()).capabilities, { key_write: false, runtime: false });
    assert.equal((await f.send("POST", "connections", { draft: f.draft })).status, 503);
    assert.equal((await f.send("PATCH", `connections/${a.id}`, { expected_revision: 1, draft: f.draft })).status, 503);
    assert.equal(
      (await f.send("POST", `connections/${a.id}/enabled`, { expected_revision: 1, enabled: true })).status,
      503,
    );
  }
  const credential = f.sql.prepare("SELECT * FROM ai_credentials").get();
  await f.ok("PATCH", `presets/${p.id}`, { expected_revision: 1, draft: { name: "One", connection_ids: [a.id] } });
  await f.ok("PUT", "bindings/interactive", binding(p.id, 0));
  await f.ok("PUT", "bindings/interactive", binding(null, 1));
  assert.deepEqual(f.sql.prepare("SELECT * FROM ai_credentials").get(), credential);
  for (const table of ["ai_runtime_grants", "ai_runtime_approvals", "ai_runtime_attempts"])
    assert.equal(f.sql.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);
  await f.ok("POST", `connections/${a.id}/enabled`, { expected_revision: 1, enabled: false });
  const before = (await f.get()).settings;
  assert(before);
  await f.ok("DELETE", `connections/${a.id}`, { expected_revision: 2, settings_revision: before.settings_revision });
  const after = (await f.get()).settings;
  assert(after);
  assert.equal(after.presets[0]?.selectable, false);
  await f.ok("DELETE", `presets/${p.id}`, { expected_revision: 2, settings_revision: after.settings_revision });
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM ai_credentials").get()?.n, 0);
});
