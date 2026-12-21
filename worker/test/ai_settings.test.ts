import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { AI_STAGES, type AiModelOption, aiDeletionImpact } from "../../shared/ai.ts";
import { AiSettingsStore, aiCredentialPurpose } from "../src/ai_settings.ts";
import { b64url, open } from "../src/crypto.ts";
import { migrations } from "../src/migrations.gen.ts";
import { workspace } from "./money_fixture.ts";

const catalog: AiModelOption[] = [
  { provider: "opencode_console", protocol: "chat_completions", model: "deepseek-v4.1-flash" },
  { provider: "cloudflare", protocol: "chat_completions", model: "fixture-cf" },
  { provider: "deepseek", protocol: "chat_completions", model: "deepseek-flash" },
];
function setup(t: TestContext) {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  sql.exec("PRAGMA foreign_keys=ON");
  for (const m of migrations.control) for (const q of m.statements) sql.exec(q);
  for (const user of ["alice", "bob"])
    sql
      .prepare("INSERT INTO users(id,email,db_name,db_url,created_at) VALUES(?,?,?,?,?)")
      .run(user, `${user}@invalid.test`, user, "https://invalid.test", "2026-12-01");
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network traffic"));
  const key = { version: 3, secret: b64url(crypto.getRandomValues(new Uint8Array(32))) };
  const store = (user = "alice", choices = catalog) => new AiSettingsStore(db, user, { catalog: choices, key });
  const data = {
    name: "Team's route",
    provider: "opencode_console",
    protocol: "chat_completions",
    model: "deepseek-v4.1-flash",
    account_id: null,
    enabled: true,
  };
  return {
    db,
    sql,
    store,
    key,
    data,
    a: store(),
    b: store("bob"),
    add: (name: string) => store().createConnection({ ...data, name, key: "offline-fixture-key" }),
  };
}

test("no installed route, grant, preset or binding; independent same-key connections and write-only storage", async (t) => {
  const { a, b, add, sql, key } = setup(t);
  assert.deepEqual(await a.read(), { settings_revision: 0, connections: [], presets: [], bindings: [] });
  const first = await add("one"),
    second = await add("two");
  assert.notEqual(first.id, second.id);
  const s = await a.read();
  assert.equal(
    s.connections.every((c) => c.key_set && c.authorization_generation === 1),
    true,
  );
  assert.equal(s.settings_revision, 2);
  assert.deepEqual(s.bindings, []);
  assert.deepEqual((await b.read()).connections, []);
  const blob = sql
    .prepare("SELECT ciphertext FROM ai_credentials WHERE user_id='alice' AND connection_id=?")
    .get(first.id)?.ciphertext;
  assert.equal(typeof blob, "string");
  const purpose = aiCredentialPurpose("alice", first.id, 1, 3);
  assert.equal(await open(key.secret, purpose, String(blob)), "offline-fixture-key");
  assert(!JSON.stringify(s).includes(String(blob)));
  assert(!JSON.stringify(s).includes("offline-fixture-key"));
  assert(!("key" in (s.connections[0] ?? {})));
});

test("validation: protocol/model/account/unknown fields are allowlisted and never reflected", async (t) => {
  const { a, data, db } = setup(t);
  for (const edit of [
    { provider: "opencode_go" },
    { provider: "constructor" },
    { model: "unlisted" },
    { protocol: "responses" },
    { provider: "cloudflare", model: "fixture-cf" },
    { account_id: "foreign-account" },
    { key: "has spaces" },
    { key: "" },
    { key: "abc\nxyz" },
    { name: "\u0000bad" },
    { base_url: "https://invalid.test" },
    { headers: {} },
    { paid: true },
    { account_pool: "free" },
    { authorization_generation: 9 },
  ]) {
    await assert.rejects(a.createConnection({ ...data, key: "offline-fixture", ...edit }), {
      code: "invalid_ai_settings",
    });
  }
  await assert.rejects(a.createConnection(data), { code: "invalid_ai_settings" });
  const unconfigured = new AiSettingsStore(db, "alice", { catalog });
  await assert.rejects(unconfigured.createConnection({ ...data, key: "offline-fixture" }), {
    code: "ai_key_unavailable",
  });
  assert.equal((await a.read()).settings_revision, 0);
});

test("CAS rejects concurrent stale changes; settings edits don't race a key rotation", async (t) => {
  const { a, data, add, sql, key } = setup(t);
  const first = await add("one");
  const result = await Promise.allSettled([
    a.updateConnection(first.id, 1, { ...data, key: "new-fixture-1" }),
    a.updateConnection(first.id, 1, { ...data, key: "new-fixture-2" }),
  ]);
  assert.equal(result.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(result.filter((x) => x.status === "rejected" && x.reason.code === "stale_ai_settings").length, 1);
  const row = (await a.read()).connections[0];
  assert.equal(row?.credential_revision, 2);
  assert.equal(row?.authorization_generation, 2);
  const blob = sql.prepare("SELECT ciphertext FROM ai_credentials WHERE connection_id=?").get(first.id)?.ciphertext;
  const winning = result[0]?.status === "fulfilled" ? "new-fixture-1" : "new-fixture-2";
  assert.equal(await open(key.secret, aiCredentialPurpose("alice", first.id, 2, 3), String(blob)), winning);
  await a.updateConnection(first.id, 2, { ...data, name: "new name" });
  assert.equal((await a.read()).connections[0]?.credential_revision, 2);
  await assert.rejects(a.updateConnection(first.id, 3, { ...data, provider: "deepseek", model: "deepseek-flash" }), {
    code: "invalid_ai_settings",
  });
});

test("ordered presets may share connections; tombstones cannot be newly selected", async (t) => {
  const { a, b, add } = setup(t);
  const x = await add("X"),
    y = await add("Y");
  const current = await a.createPreset({ name: "Reverse", connection_ids: [y.id, x.id] });
  const reused = await a.createPreset({ name: "Other", connection_ids: [x.id] });
  await assert.rejects(a.createPreset({ name: "dup", connection_ids: [x.id, x.id] }), { code: "invalid_ai_settings" });
  await assert.rejects(b.createPreset({ name: "cross-workspace", connection_ids: [x.id] }), {
    code: "invalid_ai_settings",
  });
  const before = await a.read();
  assert.deepEqual(before.presets.find((p) => p.id === current.id)?.connection_ids, [y.id, x.id]);
  assert.equal(aiDeletionImpact(before, "connection", x.id).presets.length, 2);
  await a.updatePreset(reused.id, 1, { name: "third", connection_ids: [y.id] });
  await assert.rejects(a.deleteConnection(x.id, 1, before.settings_revision), { code: "stale_ai_settings" });
  await a.deleteConnection(x.id, 1, (await a.read()).settings_revision);
  const s = await a.read();
  assert.deepEqual(s.presets.find((p) => p.id === current.id)?.connection_ids, [y.id, x.id]);
  assert.equal(s.connections.find((c) => c.id === x.id)?.key_set, false);
  assert.equal(s.connections.find((c) => c.id === x.id)?.authorization_generation, 2);
  await a.updatePreset(current.id, 1, { name: "old reference", connection_ids: [x.id, y.id] });
  await assert.rejects(a.createPreset({ name: "new reference", connection_ids: [x.id] }), {
    code: "invalid_ai_settings",
  });
});

test("atomic explicit bindings, draft state, independent contexts, preserved references after delete", async (t) => {
  const { a, b, store, add } = setup(t);
  const c = await add("route"),
    p = await a.createPreset({ name: "configured", connection_ids: [c.id] });
  const draft = await a.createPreset({ name: "empty", connection_ids: [] });
  const bind = (id: string | null, version = 0) =>
    AI_STAGES.map((stage) => ({ stage, preset_id: id, expected_revision: version }));
  await assert.rejects(a.setBindings("mcp", bind(draft.id)), { code: "invalid_ai_settings" });
  await assert.rejects(b.setBindings("mcp", bind(p.id)), { code: "invalid_ai_settings" });
  const selected = await a.setBindings("interactive", bind(p.id));
  assert.deepEqual(
    selected.map((b) => b.stage),
    [...AI_STAGES],
  );
  await assert.rejects(
    a.setBindings(
      "interactive",
      bind(null, 1).map((b, i) => ({ ...b, expected_revision: i === 1 ? 0 : 1 })),
    ),
    { code: "stale_ai_settings" },
  );
  let s = await a.read();
  assert.equal(s.bindings.length, 3);
  assert(s.bindings.every((b) => b.context === "interactive" && b.preset_id === p.id && b.revision === 1));
  await store("alice", []).setConnectionEnabled(c.id, 1, false);
  s = await a.read();
  assert.equal(s.presets.find((x) => x.id === p.id)?.selectable, false);
  assert.equal(s.connections[0]?.authorization_generation, 2);
  await assert.rejects(a.setBindings("morning", bind(p.id)), { code: "invalid_ai_settings" });
  await a.setConnectionEnabled(c.id, 2, true);
  assert.equal((await a.read()).connections[0]?.authorization_generation, 2);
  const preview = await a.read();
  assert.equal(aiDeletionImpact(preview, "preset", p.id).bindings.length, 3);
  await a.deletePreset(p.id, 1, preview.settings_revision);
  s = await a.read();
  assert.equal(s.presets.find((x) => x.id === p.id)?.selectable, false);
  assert(s.bindings.every((b) => b.preset_id === p.id));
  await a.setBindings("interactive", bind(null, 1));
  assert((await a.read()).bindings.every((b) => b.preset_id === null && b.revision === 2));
});

test("archive churn does not expand the editor snapshot or block live changes", async (t) => {
  const { a, add, sql } = setup(t);
  const past = await add("archive connection");
  const archived = await a.createPreset({ name: "archive preset", connection_ids: [past.id] });
  await a.deletePreset(archived.id, 1, (await a.read()).settings_revision);
  await a.deleteConnection(past.id, 1, (await a.read()).settings_revision);

  // Physical audit rows remain, but neither unbound preset nor unreferenced deleted connection is fetched.
  assert.deepEqual(
    sql.prepare("SELECT deleted FROM ai_presets WHERE user_id=? AND id=?").get("alice", archived.id)?.deleted,
    1,
  );
  assert.equal(
    sql.prepare("SELECT deleted FROM ai_connections WHERE user_id=? AND id=?").get("alice", past.id)?.deleted,
    1,
  );
  assert.equal(
    sql.prepare("SELECT connection_id FROM ai_preset_routes WHERE user_id=? AND preset_id=?").get("alice", archived.id)
      ?.connection_id,
    past.id,
  );
  const live = await add("current connection");
  const bound = await a.createPreset({ name: "current preset", connection_ids: [live.id] });
  const stage = AI_STAGES[0];
  await a.setBindings("morning", [{ stage, preset_id: bound.id, expected_revision: 0 }]);
  const before = await a.read();
  assert.deepEqual(
    before.connections.map((c) => c.id),
    [live.id],
  );
  assert.deepEqual(
    before.presets.map((p) => p.id),
    [bound.id],
  );

  await a.setConnectionEnabled(live.id, 1, false);
  await a.updatePreset(bound.id, 1, { name: "updated", connection_ids: [live.id] });
  await a.deletePreset(bound.id, 2, (await a.read()).settings_revision);
  await a.deleteConnection(live.id, 2, (await a.read()).settings_revision);
  const referenced = await a.read();
  assert.equal(referenced.presets[0]?.deleted, true);
  assert.deepEqual(referenced.presets[0]?.connection_ids, [live.id]);
  assert.equal(referenced.connections[0]?.key_set, false);
  assert.equal(referenced.connections[0]?.deleted, true);

  await a.setBindings("morning", [{ stage, preset_id: null, expected_revision: 1 }]);
  const released = await a.read();
  assert.deepEqual(released.presets, []);
  assert.deepEqual(released.connections, []);
  assert.equal(sql.prepare("SELECT COUNT(*) AS count FROM ai_preset_routes WHERE user_id='alice'").get()?.count, 2);
});
