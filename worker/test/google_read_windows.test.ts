import assert from "node:assert/strict";
import test from "node:test";
import { b64url } from "../src/crypto.ts";
import { saveConnection } from "../src/google.ts";
import type { User } from "../src/users.ts";
import { workspace } from "./money_fixture.ts";

test("Google reconnect keeps pending ranges; a confirmed account switch clears them with its cursors", async () => {
  const { db, sql } = workspace();
  try {
    const env = { APP_KEY: b64url(new Uint8Array(32)) } as Env;
    const user = { id: "fixture" } as User;
    const pending = ["pending_google:calendar", "pending_google:chat", "pending_google:drive"];
    const googleKeys = [...pending, "last_sync_drive", "initial_backfill:last_sync_drive"];
    for (const key of [...googleKeys, "unrelated"]) {
      await db.run("INSERT INTO sync_state(key, value) VALUES (?, 'fixture')", [key]);
    }
    await saveConnection(env, db, user, "synthetic", "test", "a@example.com");
    for (const key of googleKeys) assert.ok(await db.one("SELECT 1 FROM sync_state WHERE key = ?", [key]));
    await saveConnection(env, db, user, "synthetic", "test", "b@example.com", true);
    for (const key of googleKeys)
      assert.equal(await db.one("SELECT 1 FROM sync_state WHERE key = ?", [key]), undefined);
    assert.ok(await db.one("SELECT 1 FROM sync_state WHERE key = 'unrelated'"));
  } finally {
    sql.close();
  }
});
