import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { b64url } from "../src/crypto.ts";
import { disconnect, saveConnection } from "../src/google.ts";
import type { User } from "../src/users.ts";
import { workspace } from "./money_fixture.ts";

function setup(t: TestContext, throughVersion?: number) {
  const { db, sql } = workspace(undefined, throughVersion !== undefined ? { throughVersion } : undefined);
  t.after(() => sql.close());
  const env = { APP_KEY: b64url(new Uint8Array(32)) } as Env;
  const user = { id: "fixture" } as User;
  const connect = (label: string, switching = false) =>
    saveConnection(env, db, user, label, label, `${label}@example.com`, switching);
  const read = () => sql.prepare("SELECT * FROM google_connection WHERE id = 1").get();
  const revoke = t.mock.method(globalThis, "fetch", async () => new Response(null));
  return { db, sql, read, connect, revoke, clear: () => disconnect(env, db, user) };
}

for (const fails of [false, true]) {
  test(`a reconnect survives an earlier disconnect when revocation ${fails ? "fails" : "succeeds"}`, async (t) => {
    const { connect, revoke, read, clear } = setup(t);
    await connect("first");
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    revoke.mock.mockImplementation(async () => {
      started.resolve();
      await resume.promise;
      if (fails) throw new Error("offline");
      return new Response(null);
    });
    const pending = clear();
    await started.promise;
    await connect("second");
    const newer = read();
    assert.equal(newer?.generation, 2);
    assert.equal(newer?.status, "connected");
    resume.resolve();
    await pending;
    assert.deepEqual(read(), newer);
    assert.equal(revoke.mock.callCount(), 1);
  });
}

test("two disconnects of the same connection invalidate it once, even if revocation fails", async (t) => {
  const { connect, revoke, read, clear } = setup(t);
  await connect("first");
  revoke.mock.mockImplementationOnce(async () => {
    await clear();
    throw new Error("offline");
  });
  await clear();
  assert.equal(revoke.mock.callCount(), 2);
  assert.equal(read()?.generation, 2);
  assert.equal(read()?.status, "disconnected");
  assert.equal(read()?.refresh_token_enc, null);
  assert.equal(read()?.scopes, "");
});

test("a disconnect without a stored token cannot clear the next connection", async (t) => {
  const { db, connect, revoke, read, clear } = setup(t);
  await clear();
  assert.equal(read()?.generation, 1);
  const run = db.run.bind(db);
  t.mock.method(db, "run", async (...args: Parameters<typeof db.run>) => {
    await connect("new");
    await run(...args);
  });
  await clear();
  assert.equal(read()?.generation, 2);
  assert.equal(read()?.status, "connected");
  assert.equal(read()?.email, "new@example.com");
  assert.equal(revoke.mock.callCount(), 0);
});

test("a failed revocation still clears the unchanged local connection", async (t) => {
  const { connect, revoke, read, clear } = setup(t);
  await connect("first");
  revoke.mock.mockImplementation(async () => {
    throw new Error("offline");
  });
  await clear();
  assert.equal(revoke.mock.callCount(), 1);
  assert.equal(read()?.generation, 2);
  assert.equal(read()?.status, "disconnected");
  assert.equal(read()?.refresh_token_enc, null);
  assert.equal(read()?.scopes, "");
});

test("Google account switch clears meeting_briefs even when switching=false, preserves on same-account reconnect, and stays safe on pre-0019", async (t) => {
  const { sql, connect } = setup(t);
  await connect("alice");
  sql
    .prepare(
      `INSERT INTO meeting_briefs(brief_key, series_key, event_key, input_hash, mode, brief_json, generated_at, updated_at)
       VALUES ('primary|s1', 'primary|s1', 'calendar:primary:e1', 'h1', 'deterministic', '{}', 'now', 'now')`,
    )
    .run();

  // Same-account reconnect keeps cached meeting_briefs intact.
  await connect("alice", false);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM meeting_briefs").get()?.n, 1);

  // Switching to a different email clears meeting_briefs even when switching=false!
  await connect("bob", false);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM meeting_briefs").get()?.n, 0);

  // Pre-0019 workspace without meeting_briefs succeeds cleanly on account switch.
  const pre = setup(t, 18);
  await pre.connect("alice", false);
  await pre.connect("bob", false);
  assert.equal(pre.read()?.email, "bob@example.com");
  assert.equal(pre.read()?.generation, 2);
});
