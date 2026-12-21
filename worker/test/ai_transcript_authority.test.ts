import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { type SourcePolicyMaterial, TranscriptAuthorityStore } from "../src/ai_transcript_authority.ts";
import { sha256 } from "../src/crypto.ts";
import { migrations } from "../src/migrations.gen.ts";
import { workspace } from "./money_fixture.ts";

function fixture(t: TestContext) {
  const control = workspace(),
    ws = workspace();
  t.after(() => {
    ws.sql.close();
    control.sql.close();
  });
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network"));
  control.sql.exec("PRAGMA foreign_keys=ON");
  for (const m of migrations.control) for (const s of m.statements) control.sql.exec(s);
  control.sql.exec(`INSERT INTO users (id,email,db_name,db_url,created_at) VALUES('owner','test@invalid','w','unused','now'),('other','other@invalid','other','unused','now');
    INSERT INTO ai_runtime_workspaces VALUES('w','owner',1,41),('other','other',1,1)`);
  const p = { ownerId: "owner", workspaceId: "w" },
    k = { ...p, sourceId: "file-1" };
  const meta = {
    id: k.sourceId,
    name: "Project sync",
    version: "123",
    modifiedTime: "2026-12-21T09:00:00Z",
    trashed: false,
    parents: ["folder-1"],
    mimeType: "application/vnd.google-apps.document",
  };
  const body = "Participant: We discussed the internal plan.\n";
  ws.sql
    .prepare("INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,updated_at) VALUES(?,?,?,?,?)")
    .run(k.sourceId, meta.name, meta.modifiedTime, body, "now");
  const s = ws.settings;
  s.drive_transcripts.folder_ids = ["folder-1"];
  const calls: { url: string; init: RequestInit }[] = [];
  const opts = {
    googleAccount: "acct",
    tokenOwner: p.ownerId,
    workspaceOwner: p.ownerId,
    body,
    blankPolicy: false,
    redirect: false,
    tabs: [{ tabProperties: { tabId: "t.0" } }] as unknown[],
    beforeRead: async (_url: string) => {},
    afterFetch: async (_material: SourcePolicyMaterial) => {},
    stamp: (m: SourcePolicyMaterial) => m,
    expiry: Date.now() + 3600_000,
    classes: ["transcripts", "history"] as ("transcripts" | "history")[],
  };
  const store = new TranscriptAuthorityStore(control.db, {
    async workspace(q) {
      return { ...q, ownerId: opts.workspaceOwner, db: ws.db };
    },
    async credentials(q) {
      return { ...q, ownerId: opts.tokenOwner, accountId: "acct", token: "TEST_TOKEN" };
    },
    async google(url, init) {
      calls.push({ url, init });
      await opts.beforeRead(url);
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer TEST_TOKEN");
      if (opts.redirect) return new Response(null, { status: 302, headers: { location: "https://never.invalid/" } });
      if (url === "https://www.googleapis.com/drive/v3/about?fields=user(permissionId)")
        return Response.json({ user: { permissionId: opts.googleAccount } });
      if (
        url ===
        `https://www.googleapis.com/drive/v3/files/${k.sourceId}?supportsAllDrives=true&fields=id,name,mimeType,parents,trashed,modifiedTime,version`
      )
        return Response.json(meta);
      if (url.startsWith(`https://docs.googleapis.com/v1/documents/${k.sourceId}?`))
        return Response.json({ documentId: meta.id, title: meta.name, tabs: opts.tabs });
      if (url === `https://www.googleapis.com/drive/v3/files/${k.sourceId}/export?mimeType=text%2Fmarkdown`)
        return new Response(opts.body);
      return assert.fail("unexpected reader path");
    },
    async classify(m) {
      await opts.afterFetch(m);
      return opts.blankPolicy
        ? null
        : {
            material: opts.stamp(m),
            stamp: "verified-policy-r1",
            validUntilMs: opts.expiry,
            inheritedClasses: opts.classes,
          };
    },
  });
  const write = async (json: string) =>
    Number(
      ws.sql.prepare("UPDATE settings SET data_json=?,version=version+1 WHERE id=1 RETURNING version").get(json)
        ?.version,
    );
  const save = () => store.saveOwnerSettings(p, s, "acct", write);
  return { store, p, k, meta, s, body, control, ws, calls, opts, save, write };
}
test("single scoped source from Google, exact owner-saved settings and independent material policy enables render inspection only", async (t) => {
  const { store, k, body, control, calls, save, meta } = fixture(t);
  assert.equal(await store.refreshSource(k), false);
  assert.deepEqual(calls, []);
  assert.equal(await save(), true);
  assert.equal(await store.refreshSource(k), true);
  assert.equal(calls.length, 5);
  const x = await store.resolve(k);
  assert.ok(x);
  assert.equal(x.bodySha256, await sha256(body));
  assert.equal(x.sourceRevision, meta.modifiedTime);
  const view = await store.previewMaterial(k);
  assert.ok(view);
  assert.equal(view.sourceLabel, meta.name);
  assert.deepEqual(view.manifest.requiredClasses, ["transcripts", "identity", "project_vocabulary", "history"]);
  assert.deepEqual(await store.previewMaterial(k), view);
  assert.equal(calls.length, 5);
  const rows = control.sql.prepare("SELECT * FROM ai_verified_transcripts").all();
  for (const privateText of [body, meta.name, "TEST_TOKEN", "test@invalid"])
    assert.ok(!JSON.stringify(rows).includes(privateText));
  for (const name of ["ai_runtime_grants", "ai_runtime_attempts", "ai_runtime_approvals", "ai_consent_previews"])
    assert.equal(control.sql.prepare(`SELECT count(*) AS n FROM ${name}`).get()?.n, 0);
});
test("no workspace token, mutable transcript/settings row or guessed tenant can establish independent provenance", async (t) => {
  const { store, k, ws, save, body, opts, calls } = fixture(t);
  assert.equal(await save(), true);
  assert.equal(await store.refreshSource({ ...k, ownerId: "other" }), false);
  assert.equal(calls.length, 0);
  opts.tokenOwner = "other";
  assert.equal(await store.refreshSource(k), false);
  assert.equal(calls.length, 0);
  opts.tokenOwner = k.ownerId;
  opts.workspaceOwner = "other";
  assert.equal(await store.refreshSource(k), false);
  assert.equal(calls.length, 0);
  opts.workspaceOwner = k.ownerId;
  opts.googleAccount = "other";
  assert.equal(await store.refreshSource(k), false);
  assert.equal(await store.resolve(k), null);
  opts.googleAccount = "acct";
  assert.equal(await store.refreshSource(k), true);
  ws.sql.exec("UPDATE transcripts SET title='Changed title'");
  assert.equal(await store.previewMaterial(k), null);
  ws.sql.exec("UPDATE transcripts SET title='Project sync',raw_markdown='different bytes'");
  assert.equal(await store.previewMaterial(k), null);
  ws.sql.prepare("UPDATE transcripts SET raw_markdown=?").run(body);
  ws.sql.exec("UPDATE settings SET data_json=replace(data_json,'folder-1','folder-2')");
  assert.equal(await store.previewMaterial(k), null);
  const count = calls.length;
  assert.equal(await store.refreshSource(k), false);
  assert.equal(calls.length, count);
});
test("out-of-folder, trashed, multi-tab, missing identity or expired policy invalidate old heads without leaking output", async (t) => {
  const x = fixture(t);
  assert.ok(await x.save());
  const loops: (() => void)[] = [
    () => {
      x.meta.parents = ["other"];
    },
    () => {
      x.meta.parents = ["folder-1", "other"];
    },
    () => {
      x.meta.trashed = true;
    },
    () => {
      x.meta.mimeType = "application/vnd.google-apps.shortcut";
    },
    () => {
      x.meta.name = "Template to exclude";
    },
    () => {
      x.opts.tabs = [{ tabProperties: { tabId: "t.0" }, childTabs: [{ tabProperties: { tabId: "t.1" } }] }];
    },
    () => {
      x.opts.body = "x".repeat(8193);
    },
    () => {
      x.opts.blankPolicy = true;
    },
    () => {
      x.opts.redirect = true;
    },
    () => {
      x.opts.stamp = (m) => ({ ...m, workspaceId: "other" });
    },
    () => {
      x.opts.expiry = 1;
    },
    () => {
      x.opts.classes = [];
    },
  ];
  for (const bad of loops) {
    const o = { ...x.opts },
      meta = { ...x.meta };
    assert.ok(await x.store.refreshSource(x.k));
    bad();
    assert.equal(await x.store.refreshSource(x.k), false);
    assert.equal(await x.store.resolve(x.k), null);
    Object.assign(x.opts, o);
    Object.assign(x.meta, meta);
  }
});
test("repeated Drive metadata guards canonical export against intervening changes", async (t) => {
  const x = fixture(t);
  assert.ok(await x.save());
  let seen = 0;
  x.opts.beforeRead = async (url) => {
    if (url.includes("supportsAllDrives") && ++seen === 2) x.meta.version = "124";
  };
  assert.equal(await x.store.refreshSource(x.k), false);
  assert.equal(await x.store.resolve(x.k), null);
});
test("independent source, workspace and policy revocation fencing prevents in-flight publication and lookup", async (t) => {
  const x = fixture(t);
  assert.ok(await x.save());
  await x.store.refreshSource(x.k);
  x.opts.afterFetch = async () => {
    await x.store.invalidateSource(x.k);
  };
  assert.equal(await x.store.refreshSource(x.k), false);
  assert.equal(await x.store.previewMaterial(x.k), null);
  x.opts.afterFetch = async () => {
    await x.store.invalidateOwner(x.p);
  };
  assert.equal(await x.store.refreshSource(x.k), false);
  assert.equal(await x.store.previewMaterial(x.k), null);
  assert.ok(await x.save());
  x.opts.afterFetch = async () => {};
  assert.ok(await x.store.refreshSource(x.k));
  x.control.sql.exec(
    "UPDATE ai_runtime_workspaces SET authorization_generation=authorization_generation+1 WHERE workspace_id='w'",
  );
  assert.equal(await x.store.previewMaterial(x.k), null);
  assert.equal(await x.store.refreshSource(x.k), false);
  assert.ok(await x.save());
  assert.ok(await x.store.refreshSource(x.k));
  x.control.sql.exec("UPDATE ai_preview_authority_heads SET valid_until_ms=1");
  assert.equal(await x.store.previewMaterial(x.k), null);
});
test("owner save never restores a revoked or superseded epoch; failed workspace save leaves prior previews held", async (t) => {
  const x = fixture(t);
  assert.ok(await x.save());
  assert.ok(await x.store.refreshSource(x.k));
  await assert.rejects(
    x.store.saveOwnerSettings(x.p, x.s, "acct", async () => {
      throw new Error("conflict");
    }),
  );
  assert.equal(await x.store.resolve(x.k), null);
  const r = await x.store.saveOwnerSettings(x.p, x.s, "acct", async (json) => {
    const v = await x.write(json);
    await x.store.invalidateOwner(x.p);
    return v;
  });
  assert.equal(r, false);
  assert.equal(await x.store.refreshSource(x.k), false);
});
