import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  type AcceptedTranscriptAttempt,
  type TranscriptReceiptPorts,
  transcriptReceiptStore,
} from "../src/ai_transcript_receipts.ts";
import { sha256 } from "../src/crypto.ts";
import { workspace } from "./money_fixture.ts";

const W = "workspace",
  ID = "attempt-fixture",
  title = "Fixture meeting",
  body = "Avery: buy the fixture lamp.";
const reply = "fixture provider reply only",
  effect = "file_id: file\nsummary: fixture effect\n";
const tu = (a: readonly unknown[]) => sha256(JSON.stringify(a));
const rel = `sha256:${"a".repeat(64)}`,
  recipe = "transcript.extract.legacy-yaml:v1";
async function fixture(t: TestContext) {
  const { db, sql } = workspace();
  const control = new DatabaseSync(":memory:");
  t.after(() => {
    sql.close();
    control.close();
  });
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network"));
  const rev = "2026-02-22T12:03:00Z",
    s = sql.prepare("SELECT version,data_json FROM settings").get();
  assert(s);
  sql
    .prepare("INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,updated_at) VALUES (?,?,?,?,?)")
    .run("file", title, rev, body, "now");
  const raw = await sha256(body),
    key = await crypto.subtle.importKey(
      "raw",
      crypto.getRandomValues(new Uint8Array(32)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
  const planId = await tu(["wb-ai-work/v1", W, "transcript", "file", rev, recipe, raw]);
  const n = new TextEncoder().encode(body).length;
  const a: AcceptedTranscriptAttempt = {
    ownerId: "owner",
    workspaceId: W,
    runId: "app-run",
    stage: "transcript_extraction",
    mode: "transcripts_only",
    unitId: await tu(["wb-ai-work/v1", planId, 0, 0, n]),
    attemptId: ID,
    manifestId: "control-manifest",
    dispatchGeneration: 2,
    claimGeneration: 1,
    authorizationGeneration: 8,
    sourceId: "file",
    sourceRevision: rev,
    planId,
    partBytes: n,
    settingsVersion: Number(s.version),
    metadataRevision: await tu([
      "wb-transcript-metadata/v1",
      W,
      "file",
      await sha256(title),
      s.version,
      await sha256(String(s.data_json)),
    ]),
    releaseDigest: rel,
    recipe,
    messageSha256: await sha256("approved message"),
    replySha256: await sha256(reply),
  };
  control.exec(
    "CREATE TABLE accepted(w TEXT,a TEXT,identity TEXT, active INTEGER, committing INTEGER DEFAULT 0, PRIMARY KEY(w,a));",
  );
  control.prepare("INSERT INTO accepted(w,a,identity,active) VALUES(?,?,?,1)").run(W, ID, JSON.stringify(a));
  const setSlot = () => {
    sql
      .prepare(`INSERT INTO ai_hosted_workspace_slot(
      singleton,owner_id,workspace_id,consent_id,run_id,nonce,mode,dispatch_generation,claim_generation)
      VALUES(1,?,?, 'consent',?, 'fixture-nonce',?,?,?)`)
      .run(a.ownerId, W, a.runId, a.mode, a.dispatchGeneration, a.claimGeneration);
  };
  sql.prepare("INSERT INTO ai_hosted_workspace_enrollment VALUES(1,?,?)").run(a.ownerId, W);
  setSlot();
  const deadline = () => Date.now() + 30_000;
  const ports: TranscriptReceiptPorts = {
    async accepted(w, id) {
      const r = control.prepare("SELECT identity FROM accepted WHERE w=? AND a=?").get(w, id);
      return r ? JSON.parse(String(r.identity)) : null;
    },
    async workspace(owner, w) {
      return owner === a.ownerId && w === W ? db : null;
    },
    async validate(src) {
      return src.sourceId === "file" && src.body === body && src.reply === reply ? effect : null;
    },
    async withApplyPermit(f, cb) {
      const r = control
        .prepare("UPDATE accepted SET committing=1 WHERE w=? AND a=? AND active=1 AND committing=0")
        .run(f.workspaceId, f.attemptId);
      if (!r.changes) return false;
      try {
        return await cb(deadline());
      } finally {
        control.prepare("UPDATE accepted SET committing=0 WHERE w=? AND a=?").run(f.workspaceId, f.attemptId);
      }
    },
    signingVersion: 1,
    async key(v) {
      return v === 1 ? key : null;
    },
  };
  const count = (table: string) => sql.prepare(`SELECT count(*) n FROM ${table}`).get()?.n;
  const counts = () => [count("ai_hosted_transcript_effects"), count("ai_hosted_transcript_receipts")];
  return { db, sql, control, ports, store: transcriptReceiptStore(ports), a, key, counts, setSlot };
}
test("atomic stage-scoped application yields independently verified identity, not legacy extraction or ledger writes", async (t) => {
  const { store, a, sql, counts } = await fixture(t);
  assert.equal(await store.commitAccepted(W, ID, reply), "applied");
  assert.deepEqual(counts(), [1, 1]);
  assert.deepEqual(await store.readApplied(W, ID), a);
  assert.equal(await store.commitAccepted(W, ID, reply), "applied");
  assert.deepEqual(counts(), [1, 1]);
  assert.equal(sql.prepare("SELECT normalized_yaml FROM ai_hosted_transcript_effects").get()?.normalized_yaml, effect);
  assert.equal(sql.prepare("SELECT status FROM transcripts").get()?.status, "pending_extraction");
  assert.equal(sql.prepare("SELECT extracted_yaml FROM transcripts").get()?.extracted_yaml, null);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM tasks").get()?.n, 0);
  const r = sql.prepare("SELECT * FROM ai_hosted_transcript_receipts").get();
  assert(r);
  assert.equal(JSON.stringify(r).includes(reply), false);
  assert.equal(JSON.stringify(r).includes(body), false);
  const observed = await store.readApplied(W, ID);
  assert(observed);
  assert(!Object.hasOwn(observed, "mac"));
});
test("unaccepted/wrong workspace, attempt, reply, validation, key version or wrong typed secret cannot write", async (t) => {
  const { store, ports, counts, key } = await fixture(t);
  assert.equal(await store.commitAccepted("other", ID, reply), "held");
  assert.equal(await store.commitAccepted(W, "other", reply), "held");
  assert.equal(await store.commitAccepted(W, ID, "changed reply"), "held");
  ports.validate = async () => null;
  assert.equal(await store.commitAccepted(W, ID, reply), "held");
  ports.validate = async () => effect;
  ports.signingVersion = 2;
  assert.equal(await store.commitAccepted(W, ID, reply), "held");
  ports.key = async () =>
    crypto.subtle.importKey("raw", crypto.getRandomValues(new Uint8Array(32)), "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
  assert.equal(await store.commitAccepted(W, ID, reply), "held");
  ports.key = async () => key;
  ports.withApplyPermit = async () => false;
  assert.equal(await store.commitAccepted(W, ID, reply), "held");
  assert.deepEqual(counts(), [0, 0]);
});
test("revocation stops write but not reconciliation of an exact already committed checkpoint", async (t) => {
  const { control, store, a, counts } = await fixture(t);
  control.exec("UPDATE accepted SET active=0");
  assert.equal(await store.commitAccepted(W, ID, reply), "held");
  assert.deepEqual(counts(), [0, 0]);
  control.exec("UPDATE accepted SET active=1");
  assert.equal(await store.commitAccepted(W, ID, reply), "applied");
  control.exec("UPDATE accepted SET active=0");
  assert.deepEqual(await store.readApplied(W, ID), a);
  for (const entry of [
    { claimGeneration: 2 },
    { dispatchGeneration: 7 },
    { mode: "full" },
    { recipe: "synthetic" },
    { releaseDigest: `sha256:${"e".repeat(64)}` },
    { messageSha256: "e".repeat(64) },
    { replySha256: "e".repeat(64) },
    { authorizationGeneration: 2 },
  ]) {
    control.prepare("UPDATE accepted SET identity=?").run(JSON.stringify({ ...a, ...entry }));
    assert.equal(await store.readApplied(W, ID), null);
  }
});
test("lease expiry or source/metadata/pending changes between validation and workspace transaction roll back", async (t) => {
  const { ports, sql, store, counts } = await fixture(t);
  ports.withApplyPermit = async (_, cb) => cb(Date.now() - 1);
  assert.equal(await store.commitAccepted(W, ID, reply), "held");
  ports.withApplyPermit = async (_, cb) => cb(Date.now() + 90_000);
  assert.equal(await store.commitAccepted(W, ID, reply), "held");
  for (const [change, undo] of [
    ["UPDATE transcripts SET title='moved'", "UPDATE transcripts SET title='Fixture meeting'"],
    [
      "UPDATE transcripts SET raw_markdown=raw_markdown||'.'",
      "UPDATE transcripts SET raw_markdown='Avery: buy the fixture lamp.'",
    ],
    ["UPDATE transcripts SET modified_time='new'", "UPDATE transcripts SET modified_time='2026-02-22T12:03:00Z'"],
    ["UPDATE transcripts SET exported_batch_id='x'", "UPDATE transcripts SET exported_batch_id=NULL"],
    ["UPDATE settings SET version=version+1", "UPDATE settings SET version=version-1"],
    ["UPDATE settings SET data_json=data_json||' '", "UPDATE settings SET data_json=rtrim(data_json)"],
    [
      "INSERT INTO sync_state(key,value) VALUES('transcript_parts:file','[]')",
      "DELETE FROM sync_state WHERE key='transcript_parts:file'",
    ],
  ] as const) {
    ports.withApplyPermit = async (_, cb) => {
      sql.exec(change);
      return cb(Date.now() + 20000);
    };
    assert.equal(await store.commitAccepted(W, ID, reply), "held", change);
    sql.exec(undo);
  }
  assert.deepEqual(counts(), [0, 0]);
});
test("Control permit alone cannot apply without the same current protected Workspace claim and no active legacy run", async (t) => {
  const { ports, sql, store, counts, setSlot, a, control } = await fixture(t);
  const securePermit = ports.withApplyPermit.bind(ports);
  for (const alteration of [
    "DELETE FROM ai_hosted_workspace_slot",
    "UPDATE ai_hosted_workspace_slot SET cancelled=1",
    "UPDATE ai_hosted_workspace_slot SET run_id='new-run'",
    "UPDATE ai_hosted_workspace_slot SET dispatch_generation=dispatch_generation+1",
    "UPDATE ai_hosted_workspace_slot SET claim_generation=claim_generation+1",
  ]) {
    ports.withApplyPermit = (f, cb) =>
      securePermit(f, (deadline) => {
        // Race after validation while the exact separate Control fence is valid.
        assert.equal(control.prepare("SELECT committing FROM accepted").get()?.committing, 1);
        sql.exec(alteration);
        return cb(deadline);
      });
    assert.equal(await store.commitAccepted(W, ID, reply), "held", alteration);
    assert.deepEqual(counts(), [0, 0]);
    sql.exec("DELETE FROM ai_hosted_workspace_slot");
    setSlot();
  }
  ports.withApplyPermit = (f, cb) =>
    securePermit(f, (deadline) => {
      // Fault fixture: an older Workspace writer allowed an overlapping refresh despite the
      // slot exclusion trigger. The receipt guard independently fails closed.
      sql.exec(`DROP TRIGGER ai_hosted_excludes_legacy_insert;
      INSERT INTO runs(id,trigger,state,created_at) VALUES('old','hourly','queued','now');`);
      return cb(deadline);
    });
  assert.equal(await store.commitAccepted(W, ID, reply), "held");
  assert.deepEqual(counts(), [0, 0]);
  sql.exec("DELETE FROM runs WHERE id='old'");
  ports.withApplyPermit = securePermit;
  assert.equal(await store.commitAccepted(W, ID, reply), "applied");
  sql.exec("DELETE FROM ai_hosted_workspace_slot");
  assert.deepEqual(await store.readApplied(W, ID), a); // receipt, not authority for another write.
});
test("stored row alone, changed effect, missing pair, altered MAC/identity or unknown key must not release hold", async (t) => {
  const { store, ports, sql, key } = await fixture(t);
  assert.equal(await store.commitAccepted(W, ID, reply), "applied");
  const r = sql.prepare("SELECT * FROM ai_hosted_transcript_receipts").get();
  assert(r);
  sql.prepare("UPDATE ai_hosted_transcript_receipts SET mac=?").run("A".repeat(43));
  assert.equal(await store.readApplied(W, ID), null);
  sql.prepare("UPDATE ai_hosted_transcript_receipts SET mac=?").run(String(r.mac));
  sql.exec("UPDATE ai_hosted_transcript_effects SET normalized_yaml='replaced'");
  sql.prepare("UPDATE ai_hosted_transcript_receipts SET effect_sha256=?").run(await sha256("replaced"));
  assert.equal(await store.readApplied(W, ID), null);
  sql.prepare("UPDATE ai_hosted_transcript_effects SET normalized_yaml=?").run(effect);
  sql.prepare("UPDATE ai_hosted_transcript_receipts SET effect_sha256=?").run(String(r.effect_sha256));
  ports.key = async () => null;
  assert.equal(await store.readApplied(W, ID), null);
  ports.key = async () => key;
  assert.notEqual(await store.readApplied(W, ID), null);
  sql.exec("UPDATE ai_hosted_transcript_receipts SET identity_json='{}'");
  assert.equal(await store.readApplied(W, ID), null);
});
test("receipt insert rollback and unknown commit ACK never cause a second application", async (t) => {
  const { ports, db, sql, store, counts, a } = await fixture(t);
  sql.exec(
    "CREATE TRIGGER refuse_receipt BEFORE INSERT ON ai_hosted_transcript_receipts BEGIN SELECT RAISE(IGNORE); END;",
  );
  assert.equal(await store.commitAccepted(W, ID, reply), "held");
  assert.deepEqual(counts(), [0, 0]);
  sql.exec("DROP TRIGGER refuse_receipt");
  ports.workspace = async () => ({
    all: db.all.bind(db),
    tx: async (...args) => {
      await db.tx(...args);
      throw Error("simulated lost acknowledgement");
    },
  });
  assert.equal(await store.commitAccepted(W, ID, reply), "held");
  assert.deepEqual(counts(), [1, 1]);
  assert.deepEqual(await transcriptReceiptStore(ports).readApplied(W, ID), a);
  assert.equal(await store.commitAccepted(W, ID, reply), "applied");
  assert.deepEqual(counts(), [1, 1]);
});
test("concurrent applies cannot create duplicate effects; raw/normalized material size is bounded", async (t) => {
  const { ports, store, counts } = await fixture(t);
  assert.equal(await store.commitAccepted(W, ID, "x".repeat(32769)), "held");
  ports.validate = async () => "x".repeat(32769);
  assert.equal(await store.commitAccepted(W, ID, reply), "held");
  ports.validate = async () => effect;
  const rr = await Promise.all([store.commitAccepted(W, ID, reply), store.commitAccepted(W, ID, reply)]);
  assert(rr.includes("applied"));
  assert.deepEqual(counts(), [1, 1]);
});
