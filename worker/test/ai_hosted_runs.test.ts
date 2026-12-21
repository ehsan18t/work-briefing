import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { HostedGrants } from "../src/ai_grant_store.ts";
import type { VerifiedGrantJob } from "../src/ai_grants.ts";
import {
  cancelHostedRun,
  dbNow,
  frozenRouteEligible,
  type HostedConsentPort,
  invalidateHostedWorkspace,
  queueHostedRun,
} from "../src/ai_hosted_runs.ts";
import { sha256 } from "../src/crypto.ts";
import { migrations } from "../src/migrations.gen.ts";
import { workspace } from "./money_fixture.ts";

const p = { ownerId: "p", workspaceId: "w" },
  classes = ["transcripts", "identity", "project_vocabulary"];
const validUntil = 4_000_000_000_000;
function setup(t: TestContext) {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  t.mock.method(globalThis, "fetch", () => assert.fail("No network allowed"));
  sql.exec("PRAGMA foreign_keys=ON");
  for (const m of migrations.control) for (const s of m.statements) sql.exec(s);
  sql.exec(`INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('p','x@example.invalid','w','unused','now');
 INSERT INTO ai_settings_versions VALUES('p',2); INSERT INTO ai_runtime_workspaces VALUES ('w','p',1,8);
 INSERT INTO ai_hosted_installations VALUES('w',1,'fixture/proj','42','8','r-12','${"a".repeat(40)}','sha256:${"b".repeat(64)}','https://worker.invalid/ai/runner',3,8000,${validUntil});
 INSERT INTO ai_presets VALUES('p','choice','this order',4,0);
 INSERT INTO ai_bindings VALUES('p','interactive','transcript_extraction','choice',3);
 INSERT INTO ai_preview_authority_heads VALUES('p','w','file',5,${validUntil});`);
  for (const [i, k] of ["skip", "b", "a"].entries()) {
    sql
      .prepare(
        "INSERT INTO ai_connections VALUES('p',?,?,'deepseek','chat_completions','deepseek-flash',NULL,?,0,7,4,1)",
      )
      .run(k, k, k === "skip" ? 0 : 1);
    sql.prepare("INSERT INTO ai_credentials VALUES('p',?,4,1,'placeholder')").run(k);
    sql.prepare("INSERT INTO ai_preset_routes VALUES('p','choice',?,?)").run(i, k);
    sql
      .prepare("INSERT INTO ai_runtime_approvals VALUES('p',?,'pool','data','budget',7,1,7,4,1,'known_nonbillable',?)")
      .run(k, JSON.stringify(classes));
  }
  function consent(id: string) {
    sql
      .prepare(
        "INSERT INTO ai_consent_previews(id,owner_id,workspace_id,source_id,digest,expires_ms,consent_id) VALUES(?,'p','w','file',?,?,?)",
      )
      .run(id, "d".repeat(64), validUntil, id);
  }
  // Faithful internal dependency port: preview lane owns how identity-bound metadata is derived and consent is issued.
  const consents: HostedConsentPort = {
    prepareConsumption: async (pr, id, run) => {
      const args = [pr.ownerId, pr.workspaceId, id];
      const pred = "(owner_id,workspace_id,consent_id)=(?,?,?) AND consumed_by_run IS NULL";
      return {
        sourceRevision: "source-rev",
        metadataRevision: "metadata-rev",
        renderDigest: "e".repeat(64),
        authorityGeneration: 5,
        authorityValidUntilMs: validUntil,
        expiresMs: validUntil,
        settingsRevision: 2,
        target: { stage: "transcript_extraction", source_id: "file" },
        presetId: "choice",
        presetRevision: 4,
        approvedConnectionIds: ["b", "a"],
        approvedDataClasses: classes,
        paid: false,
        frozenDigest: "d".repeat(64),
        guard: {
          sql: `EXISTS(SELECT 1 FROM ai_consent_previews WHERE ${pred} AND expires_ms>${dbNow}) AND EXISTS(SELECT 1 FROM ai_preview_authority_heads WHERE owner_id='p' AND workspace_id='w' AND source_id='file' AND generation=5)`,
          args,
        },
        mark: { sql: `UPDATE ai_consent_previews SET consumed_by_run=? WHERE ${pred}`, args: [run, ...args] },
      };
    },
  };
  const expected: VerifiedGrantJob = {
    issuer: "https://token.actions.githubusercontent.com",
    repositoryId: "42",
    ref: "refs/tags/r-12",
    workflowRef: "fixture/proj/.github/workflows/hosted-ai.yml@refs/tags/r-12",
    workflowSha: "a".repeat(40),
    releaseDigest: `sha256:${"b".repeat(64)}`,
    audience: "https://worker.invalid/ai/runner",
    event: "workflow_dispatch",
    githubRunId: "78",
    githubAttempt: 1,
    expiresAt: validUntil,
  };
  let job = { ...expected };
  const grants = new HostedGrants(db, { verify: async (token) => (token === "trusted" ? { ...job } : null) });
  function dispatch(run: string) {
    sql.prepare("INSERT INTO ai_runtime_dispatches VALUES(?,'42','78',1,1,0,0)").run(run);
  }
  async function enqueued() {
    consent("confirmed");
    const out = await queueHostedRun(db, consents, p, "confirmed");
    assert.ok(out);
    return out.runId;
  }
  async function bound() {
    const run = await enqueued();
    assert.ok(await grants.freeze(run));
    dispatch(run);
    assert.ok(await grants.bind(run));
    return run;
  }
  return {
    db,
    sql,
    consents,
    consent,
    expected,
    updateJob: (patch: Partial<VerifiedGrantJob>) => {
      job = { ...expected, ...patch };
    },
    grants,
    dispatch,
    enqueued,
    bound,
  };
}
test("one consent commits once, returns exact run on concurrent replay and freezes the eligible preset order without reindexing source positions", async (t) => {
  const f = setup(t);
  f.consent("one");
  const queued = await Promise.all([
    queueHostedRun(f.db, f.consents, p, "one"),
    queueHostedRun(f.db, f.consents, p, "one"),
  ]);
  assert.ok(queued[0]);
  assert.ok(queued[1]);
  assert.equal(queued[0].runId, queued[1].runId);
  assert.deepEqual(queued.map((q) => q?.created).sort(), [false, true]);
  const row = f.sql.prepare("SELECT * FROM ai_hosted_intents").get();
  assert.ok(row);
  assert.deepEqual(
    JSON.parse(String(row.routes_snapshot)).map((r: { ordinal: number; position: number; connectionId: string }) => [
      r.ordinal,
      r.position,
      r.connectionId,
    ]),
    [
      [0, 1, "b"],
      [1, 2, "a"],
    ],
  );
  assert.equal(row.metadata_revision, "metadata-rev");
  assert.equal(row.render_digest, "e".repeat(64));
  assert.equal(row.consent_digest, "d".repeat(64));
  assert.equal(
    f.sql.prepare("SELECT consumed_by_run FROM ai_consent_previews").get()?.consumed_by_run,
    queued[0].runId,
  );
  assert.equal(f.sql.prepare("SELECT count(*) n FROM ai_runtime_grants").get()?.n, 0);
});
test("different consent conflicts without burning confirmation; cancellation preserves history and allows next intent", async (t) => {
  const f = setup(t);
  const first = await f.enqueued();
  f.consent("other");
  assert.equal(await queueHostedRun(f.db, f.consents, p, "other"), null);
  assert.equal(
    f.sql.prepare("SELECT consumed_by_run FROM ai_consent_previews WHERE id='other'").get()?.consumed_by_run,
    null,
  );
  assert.equal(await cancelHostedRun(f.db, { ...p, ownerId: "stranger" }, first), false);
  assert.equal(await cancelHostedRun(f.db, p, first), true);
  assert.equal((await queueHostedRun(f.db, f.consents, p, "confirmed"))?.runId, first);
  assert.ok((await queueHostedRun(f.db, f.consents, p, "other"))?.created);
});
test("unverified or changed authority and incompatible installation keep consent untouched", async (t) => {
  for (const statement of [
    "UPDATE ai_hosted_installations SET tag='HEAD'",
    "UPDATE ai_hosted_installations SET audience='https://different.invalid'",
    "UPDATE ai_hosted_installations SET valid_until_ms=1",
    "UPDATE ai_preview_authority_heads SET generation=8",
    "UPDATE ai_runtime_approvals SET billing='paid' WHERE connection_id='b'",
    "UPDATE ai_runtime_approvals SET allowed_classes_json='[]' WHERE connection_id='a'",
  ]) {
    const f = setup(t);
    f.consent("pending");
    f.sql.exec(statement);
    assert.equal(await queueHostedRun(f.db, f.consents, p, "pending"), null, statement);
    assert.equal(f.sql.prepare("SELECT consumed_by_run FROM ai_consent_previews").get()?.consumed_by_run, null);
  }
});
test("lost transaction acknowledgement recovers only the exact committed owner/workspace intent", async (t) => {
  const f = setup(t);
  f.consent("one");
  let thrown = false;
  const op = f.db.tx.bind(f.db);
  t.mock.method(f.db, "tx", async (...args: Parameters<typeof op>) => {
    const r = await op(...args);
    if (!thrown) {
      thrown = true;
      throw Error("ack lost");
    }
    return r;
  });
  const r = await queueHostedRun(f.db, f.consents, p, "one");
  assert.ok(r);
  assert.equal(r.created, false);
  assert.equal(await queueHostedRun(f.db, f.consents, { ...p, workspaceId: "z" }, "one"), null);
});
test("no verified dispatch or attested job means no claim; one correct lease, no token stored, recheck identity on each RPC", async (t) => {
  const f = setup(t);
  const run = await f.enqueued();
  assert.equal(await f.grants.freeze("fabricated"), false);
  assert.ok(await f.grants.freeze(run));
  assert.equal(await f.grants.bind(run), false);
  assert.equal(await f.grants.claim(p, run, "trusted"), null);
  f.dispatch(run);
  assert.ok(await f.grants.bind(run));
  for (const patch of [
    { githubRunId: "79" },
    { githubAttempt: 2 },
    { releaseDigest: `sha256:${"c".repeat(64)}` },
    { workflowSha: "0".repeat(40) },
    { expiresAt: 1 },
  ]) {
    f.updateJob(patch);
    assert.equal(await f.grants.claim(p, run, "trusted"), null);
  }
  f.updateJob({});
  assert.equal(await f.grants.claim({ ...p, ownerId: "bad" }, run, "trusted"), null);
  assert.equal(await f.grants.claim(p, run, "unverified"), null);
  const claims = await Promise.all([f.grants.claim(p, run, "trusted"), f.grants.claim(p, run, "trusted")]);
  const a = claims.find(Boolean);
  assert.ok(a);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.match(a.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(f.sql.prepare("SELECT lease_hash FROM ai_hosted_intents").get()?.lease_hash, await sha256(a.token));
  assert.ok(await f.grants.authenticate(p, run, 1, a.token, "trusted"));
  assert.equal(await f.grants.authenticate(p, run, 2, a.token, "trusted"), null);
  assert.equal(await f.grants.authenticate(p, run, 1, "x".repeat(43), "trusted"), null);
  f.updateJob({ githubRunId: "79" });
  assert.equal(await f.grants.authenticate(p, run, 1, a.token, "trusted"), null);
});
test("stale source heads, released install and runtime revocation block even actor-only RPCs without a token-generation change", async (t) => {
  for (const statement of [
    "UPDATE ai_preview_authority_heads SET generation=8",
    "UPDATE ai_hosted_installations SET generation=2",
    "UPDATE ai_runtime_workspaces SET enabled=0",
  ]) {
    const f = setup(t),
      run = await f.bound(),
      lease = await f.grants.claim(p, run, "trusted");
    assert.ok(lease);
    f.sql.exec(statement);
    assert.equal(await f.grants.authenticate(p, run, 1, lease.token, "trusted"), null, statement);
  }
});
test("cancel/reconnect during claim CAS revokes access, preserves consumed consent and any existing holds", async (t) => {
  const f = setup(t),
    run = await f.bound();
  const op = f.db.tx.bind(f.db);
  let race = false;
  t.mock.method(f.db, "tx", async (...args: Parameters<typeof op>) => {
    if (!race && args[0].some((q) => q.sql.includes("SET lease_hash=?"))) {
      race = true;
      await invalidateHostedWorkspace(f.db, p);
    }
    return op(...args);
  });
  assert.equal(await f.grants.claim(p, run, "trusted"), null);
  assert.equal(f.sql.prepare("SELECT revoked FROM ai_runtime_grants").get()?.revoked, 1);
  assert.equal(f.sql.prepare("SELECT lease_hash FROM ai_hosted_intents").get()?.lease_hash, null);
  assert.equal(f.sql.prepare("SELECT consumed_by_run FROM ai_consent_previews").get()?.consumed_by_run, run);
});

test("settings edits and reorders affect future runs, not one already frozen; a newly enabled route never substitutes", async (t) => {
  const f = setup(t),
    run = await f.enqueued();
  f.sql.exec(`UPDATE ai_settings_versions SET revision=3;
  UPDATE ai_presets SET revision=5,name='future order';
  UPDATE ai_preset_routes SET position=10+position WHERE position>0;
  UPDATE ai_preset_routes SET position=13-position WHERE position>10;
  UPDATE ai_connections SET enabled=1 WHERE id='skip';
  UPDATE ai_bindings SET preset_id=NULL,revision=4;`);
  assert.ok(await f.grants.freeze(run));
  f.dispatch(run);
  assert.ok(await f.grants.bind(run));
  const lease = await f.grants.claim(p, run, "trusted");
  assert.ok(lease);
  assert.ok(await f.grants.authenticate(p, run, 1, lease.token, "trusted"));
  const row = f.sql.prepare("SELECT selection_json FROM ai_runtime_grants WHERE run_id=?").get(run);
  assert.deepEqual(
    JSON.parse(String(row?.selection_json)).stages[0].routes.map((r: { connectionId: string }) => r.connectionId),
    ["b", "a"],
  );
  const eligible = f.sql.prepare(
    `SELECT ${frozenRouteEligible("i", "?")} AS allowed FROM ai_hosted_intents i WHERE run_id=?`,
  );
  assert.equal(eligible.get(0, run)?.allowed, 1);
  assert.equal(eligible.get(1, run)?.allowed, 1);
  assert.equal(eligible.get(2, run)?.allowed, 0);
  f.sql.exec("UPDATE ai_connections SET enabled=0 WHERE id='b'");
  assert.equal(eligible.get(0, run)?.allowed, 0);
  assert.equal(eligible.get(1, run)?.allowed, 1);
  f.sql.exec("UPDATE ai_connections SET credential_revision=5 WHERE id='a'");
  assert.equal(eligible.get(1, run)?.allowed, 0);
  // This is deliberately only an actor/lease proof, not eligibility of either route.
  assert.ok(await f.grants.authenticate(p, run, 1, lease.token, "trusted"));
});

test("exact frozen route is required for new claim; cooldown, quota and invalid key are route-specific", async (t) => {
  const f = setup(t),
    run = await f.bound();
  const eligible = f.sql.prepare(
    `SELECT ${frozenRouteEligible("i", "?")} AS allowed FROM ai_hosted_intents i WHERE run_id=?`,
  );
  f.sql.exec(`INSERT INTO ai_runtime_route_blocks VALUES('p','b',${validUntil},0);
   INSERT INTO ai_runtime_invalid_credentials VALUES('p','a',4);`);
  assert.equal(eligible.get(0, run)?.allowed, 0);
  assert.equal(eligible.get(1, run)?.allowed, 0);
  assert.equal(await f.grants.claim(p, run, "trusted"), null);
  f.sql.exec(`UPDATE ai_runtime_route_blocks SET cooldown_until_ms=0,quota_until_ms=${validUntil};
  DELETE FROM ai_runtime_invalid_credentials;
  UPDATE ai_runtime_approvals SET billing='paid' WHERE connection_id='a';`);
  assert.equal(eligible.get(0, run)?.allowed, 0);
  assert.equal(eligible.get(1, run)?.allowed, 0);
  assert.equal(await f.grants.claim(p, run, "trusted"), null);
  f.sql.exec("UPDATE ai_runtime_approvals SET billing='known_nonbillable' WHERE connection_id='a'");
  assert.equal(eligible.get(1, run)?.allowed, 1);
  assert.ok(await f.grants.claim(p, run, "trusted"));
});
