import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import cases from "../../tests/fixtures/ai/worker_transcript_cases.json" with { type: "json" };
import { HostedGrants } from "../src/ai_grant_store.ts";
import type { VerifiedGrantJob } from "../src/ai_grants.ts";
import { hostedJobContext } from "../src/ai_job_context.ts";
import { ConsentStore } from "../src/ai_preview.ts";
import { handleHostedJob, handleHostedOwner } from "../src/ai_run_api.ts";
import {
  controlHostedRecovery,
  controlOperations,
  coordinateHostedRuns,
  type HostedRunOperations,
  type HostedRuntime,
  stage,
} from "../src/ai_runtime.ts";
import { inspectHostedTranscript, type TranscriptAuthority } from "../src/ai_transcript_render.ts";
import { handleApi } from "../src/api.ts";
import { sha256 } from "../src/crypto.ts";
import { errorResponse } from "../src/http.ts";
import { migrations } from "../src/migrations.gen.ts";
import { changeRunnerIdentity } from "../src/runs.ts";
import { toUser } from "../src/users.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

const origin = "https://app.invalid",
  owner = { ownerId: "owner", workspaceId: "w" },
  user = toUser({ id: "owner", email: "owner@example.invalid" });
const css = ["transcripts", "identity", "project_vocabulary"] as const;
const preset = crypto.randomUUID(),
  connection = crypto.randomUUID(),
  end = 4_000_000_000_000;
const gh = {
  issuer: "https://token.actions.githubusercontent.com",
  audience: `${origin}/ai/runner`,
  repositoryId: "42",
  workflowSha: "a".repeat(40),
  workflowRef: "test/repo/.github/workflows/hosted-ai.yml@refs/tags/v1",
  githubRunId: "96",
  githubAttempt: 1,
  event: "workflow_dispatch",
  ref: "refs/tags/v1",
  releaseDigest: `sha256:${"b".repeat(64)}`,
  expiresAt: end,
} satisfies VerifiedGrantJob;
const jobReq = (path: string, data: object, headers: Record<string, string> = {}) =>
  new Request(`${origin}/api/job/ai/v1/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer aaa.bbb.ccc", ...headers },
    body: JSON.stringify(data),
  });
const ownerReq = (path: string, data?: object, headers: Record<string, string> = {}) =>
  new Request(origin + path, {
    method: data ? "POST" : "GET",
    headers: { "Content-Type": "application/json", "X-Requested-With": "briefing", ...headers },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
const insertRun = "INSERT INTO runs(id,trigger,state,created_at,ai_mode) VALUES('normal','manual','queued','now',?)";
async function fixture(t: TestContext) {
  t.mock.method(globalThis, "fetch", () => assert.fail("No outbound access in hosted composition tests"));
  const control = workspace(),
    ws = workspace();
  t.after(() => {
    control.sql.close();
    ws.sql.close();
  });
  for (const m of migrations.control) for (const q of m.statements) control.sql.exec(q);
  control.sql.exec(`PRAGMA foreign_keys=ON;
    INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('owner','owner@example.invalid','w','unused','now');
    INSERT INTO ai_settings_versions VALUES('owner',2);INSERT INTO ai_runtime_workspaces VALUES('w','owner',1,9);
    INSERT INTO ai_hosted_installations VALUES('w',1,'test/repo','42','12','v1','${gh.workflowSha}','${gh.releaseDigest}','${gh.audience}',2,5000,${end});
    INSERT INTO ai_presets VALUES('owner','${preset}','Chosen',4,0); INSERT INTO ai_bindings VALUES('owner','interactive','transcript_extraction','${preset}',1);
    INSERT INTO ai_connections VALUES('owner','${connection}','Fixture','deepseek','chat_completions','deepseek-flash',NULL,1,0,2,1,3);
    INSERT INTO ai_credentials VALUES('owner','${connection}',1,1,'NO-ACTUAL-KEY');
    INSERT INTO ai_preset_routes VALUES('owner','${preset}',0,'${connection}');
    INSERT INTO ai_runtime_approvals VALUES('owner','${connection}','pool','data','budget',5,1,2,1,3,'known_nonbillable','${JSON.stringify(css)}');`);
  ws.sql.exec("PRAGMA foreign_keys=ON; INSERT INTO ai_hosted_workspace_enrollment VALUES(1,'owner','w')");
  const row = cases[0]?.row;
  ws.sql.prepare("UPDATE settings SET version=?,data_json=? WHERE id=1").run(row.version, row.data_json);
  ws.sql
    .prepare("INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,updated_at) VALUES(?,?,?,?,'now')")
    .run(row.file_id, row.title, row.modified_time, row.raw_markdown);
  control.sql.prepare("INSERT INTO ai_preview_authority_heads VALUES('owner','w',?,1,?)").run(row.file_id, end);
  const att = {
    ...owner,
    sourceId: row.file_id,
    sourceRevision: row.modified_time,
    bodySha256: await sha256(row.raw_markdown),
    titleSha256: await sha256(row.title),
    settingsSha256: await sha256(row.data_json),
    settingsVersion: row.version,
    inheritedClasses: ["transcripts"] as const,
    db: ws.db,
  };
  const authority: TranscriptAuthority = async (p) =>
    p.ownerId === owner.ownerId && p.workspaceId === owner.workspaceId && p.sourceId === row.file_id ? att : null;
  const consent = new ConsentStore(control.db, async (p, target) => {
    const manifest = await inspectHostedTranscript(authority, { ...p, sourceId: target.source_id });
    return manifest
      ? {
          ...p,
          sourceId: manifest.sourceId,
          sourceLabel: "Synthetic",
          sourceRevision: row.modified_time,
          metadataRevision: manifest.metadataRevision,
          recipe: manifest.recipe,
          renderDigest: manifest.messageSha256,
          generation: 1,
          validUntilMs: end,
          requiredClasses: manifest.requiredClasses,
          capability: "ready",
          routes: [
            { id: connection, approvalRevision: 5, poolLabel: "Fixture", upstreamLabel: "Fixture", terms: "verified" },
          ],
        }
      : null;
  });
  let dispatches = 0,
    hearings = 0,
    retire = false,
    verified: VerifiedGrantJob = { ...gh };
  const grants = new HostedGrants(control.db, { verify: async () => null });
  const ops = controlOperations(
    control.db,
    consent,
    grants,
    async (_p, id) => {
      dispatches++;
      control.sql.prepare("INSERT INTO ai_runtime_dispatches VALUES(?,'42','96',1,1,0,0)").run(id);
      return true;
    },
    async () => retire,
  );
  const jobs = hostedJobContext(control.db, {
    origin,
    verifier: { verify: async (evidence) => (evidence === "aaa.bbb.ccc" ? { ...verified } : null) },
    authority,
    workspace: async (p) => ({ ...p, db: ws.db }),
    execution: () => ({
      execute: async () => {
        hearings++;
        return { kind: "held" };
      },
      reconcile: async () => ({ kind: "held" }),
    }),
  });
  const runtime: HostedRuntime = {
    ...jobs,
    ...coordinateHostedRuns(ops),
    consent,
    owner: async (id) => (id === owner.ownerId ? owner : null),
    status: async () => ({
      v: 1,
      enrolled: true,
      stage,
      runtime: "ready",
      reason: "ready",
      repository: "test/repo",
      release_tag: "v1",
      release_sha: gh.workflowSha,
    }),
    catalog: async () => ({
      bound_preset_id: preset,
      sources: [{ id: row.file_id, label: "Synthetic" }],
      presets: [{ id: preset, name: "Chosen" }],
    }),
  };
  const ownerApi = async (r: Request) => {
    try {
      return await handleHostedOwner(r, user, ws.db, runtime);
    } catch (e) {
      return errorResponse(e);
    }
  };
  const jobApi = async (r: Request) => {
    try {
      return await handleHostedJob(r, runtime);
    } catch (e) {
      return errorResponse(e);
    }
  };
  async function confirm() {
    const preview = await ownerApi(ownerReq("/api/ai/preview", { stage, source_id: row.file_id }));
    assert.equal(preview.status, 200, await preview.clone().text());
    const v = await preview.json();
    const confirmed = await ownerApi(
      ownerReq("/api/ai/consents", {
        preview_id: v.preview_id,
        confirm: true,
        paid: false,
        approved_connection_ids: [connection],
        approved_data_classes: v.required_data_classes,
      }),
    );
    assert.equal(confirmed.status, 200, await confirmed.clone().text());
    return (await confirmed.json()).consent_id as string;
  }
  return {
    ws,
    control,
    runtime,
    ops,
    ownerApi,
    jobApi,
    row,
    confirm,
    dispatches: () => dispatches,
    hearings: () => hearings,
    retire: () => {
      retire = true;
    },
    identity: (j: VerifiedGrantJob) => {
      verified = j;
    },
  };
}

test("real SQLite Control consent → one dispatch → job-only metadata/claim → protected run; no secrets, no replay", async (t) => {
  const f = await fixture(t);
  const id = await f.confirm();
  assert.equal(f.dispatches(), 0);
  const start = () => f.ownerApi(ownerReq("/api/runs/with-ai", { consent_id: id }));
  const first = await start();
  assert.equal(first.status, 201, await first.clone().text());
  const receipt = await first.json();
  assert.equal(receipt.run.state, "pending");
  assert.equal(receipt.created, true);
  assert.deepEqual(await (await start()).json(), { ...receipt, created: false });
  const run = receipt.run.id;
  const base = { v: 1, request_id: crypto.randomUUID(), app_run_id: run };
  const prepared = await (await f.jobApi(jobReq("prepare", base))).json();
  assert.equal(prepared.kind, "prepared", JSON.stringify(prepared));
  assert.equal(prepared.workspace_id, owner.workspaceId);
  assert.equal(prepared.work.primary.source_id, f.row.file_id);
  assert.ok(!JSON.stringify(prepared).includes(f.row.raw_markdown));
  assert.ok(!JSON.stringify(prepared).includes("NO-ACTUAL-KEY"));
  const wire = { ...base, workspace_id: owner.workspaceId };
  const wrong = await (await f.jobApi(jobReq("claim", { ...wire, workspace_id: "wrong" }))).json();
  assert.equal(wrong.kind, "held");
  assert.equal(await f.runtime.prepare({ ...gh }, run), null);
  const claimed = await (await f.jobApi(jobReq("claim", wire))).json();
  assert.equal(claimed.kind, "claimed", JSON.stringify(claimed));
  assert.equal(claimed.claim_generation, 1);
  assert.equal((await (await f.jobApi(jobReq("claim", wire))).json()).kind, "held");
  const recovery = await (await f.ownerApi(ownerReq(`/api/runs/with-ai/by-consent/${id}`))).json();
  assert.equal(recovery.run.id, run);
  assert.equal(recovery.run.state, "running");
  assert.equal((await (await f.ownerApi(ownerReq("/api/runs/with-ai/current"))).json()).run.id, run);
  assert.deepEqual(await (await f.ownerApi(ownerReq(`/api/runs/with-ai/by-consent/${crypto.randomUUID()}`))).json(), {
    run: null,
  });
  const j = await f.runtime.job.verifier.verify("aaa.bbb.ccc");
  assert.ok(j);
  const active = await f.runtime.job.open(j, wire, 1, claimed.lease_token);
  assert.ok(active);
  assert.equal(await f.runtime.job.open(j, wire, 1, claimed.lease_token), null);
  assert.equal((await active.reconcile("unknown")).kind, "held");
  assert.equal(f.hearings(), 0);
  assert.equal(
    (await (await f.ownerApi(ownerReq(`/api/runs/with-ai/${run}/cancel`, {}))).json()).run.state,
    "cancelled",
  );
  const revoked = await f.runtime.job.verifier.verify("aaa.bbb.ccc");
  assert.ok(revoked);
  assert.equal(await f.runtime.job.open(revoked, wire, 1, claimed.lease_token), null);
  assert.equal(f.dispatches(), 1);
  assert.equal(f.ws.sql.prepare("SELECT cancelled FROM ai_hosted_workspace_slot").get()?.cancelled, 1);
  assert.throws(() => f.ws.sql.prepare(insertRun).run("sources_only"));
  f.retire();
  await f.runtime.cancel(owner, f.ws.db, run);
  assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_workspace_slot").get()?.n, 0);
  assert.throws(() => f.ws.sql.prepare(insertRun).run("legacy"));
  f.ws.sql.prepare(insertRun).run("sources_only");
});
test("stale or different release, changed source bytes, cancelled local slot and disconnect do not authorize metadata/claim", async (t) => {
  const f = await fixture(t),
    id = await f.confirm();
  const { run } = await f.runtime.start(owner, f.ws.db, id);
  const body = { v: 1, request_id: crypto.randomUUID(), app_run_id: run.id };
  const pre = async () => (await (await f.jobApi(jobReq("prepare", body))).json()).kind;
  f.identity({ ...gh, workflowRef: gh.workflowRef.replace("hosted-ai.yml", "refresh.yml") });
  assert.equal(await pre(), "held");
  f.identity({ ...gh, githubRunId: "97" });
  assert.equal(await pre(), "held");
  f.identity(gh);
  f.ws.sql.prepare("UPDATE transcripts SET raw_markdown='different'").run();
  assert.equal(await pre(), "held");
  f.ws.sql.prepare("UPDATE transcripts SET raw_markdown=?").run(f.row.raw_markdown);
  assert.equal(await pre(), "prepared");
  f.ws.sql.exec("UPDATE ai_hosted_workspace_slot SET cancelled=1");
  assert.equal(await pre(), "held");
  f.ws.sql.exec("UPDATE ai_hosted_workspace_slot SET cancelled=0");
  await changeRunnerIdentity(f.control.db, "owner", { sql: "DELETE FROM runners WHERE user_id='owner'" });
  assert.equal(await pre(), "held");
  assert.equal((await f.runtime.read(owner, run.id))?.state, "cancelled");
  assert.equal(f.control.sql.prepare("SELECT revoked FROM ai_runtime_grants").get()?.revoked, 1);
  assert.equal(f.dispatches(), 1);
});
test("lost queue acknowledgment never re-queues, resurrects a run or falls through to legacy/Sync-only", async (t) => {
  const f = await fixture(t),
    id = await f.confirm();
  let calls = 0;
  const ops: HostedRunOperations = {
    ...f.ops,
    queue: async (p, c) => {
      calls++;
      await f.ops.queue(p, c);
      throw Error("ack lost");
    },
  };
  const c = coordinateHostedRuns(ops);
  await assert.rejects(c.start(owner, f.ws.db, id));
  const r = await c.start(owner, f.ws.db, id);
  assert.equal(r.created, false);
  assert.equal(r.run.state, "held");
  assert.equal(calls, 1);
  assert.equal(f.dispatches(), 0);
  assert.equal(f.ws.sql.prepare("SELECT run_id FROM ai_hosted_workspace_slot").get()?.run_id, null);
  for (const mode of ["legacy", "sources_only", "full"]) assert.throws(() => f.ws.sql.prepare(insertRun).run(mode));
  assert.equal(await c.read({ ownerId: "another", workspaceId: "w" }, r.run.id), null);
  assert.equal(await c.cancel({ ownerId: "owner", workspaceId: "another" }, f.ws.db, r.run.id), null);
});
test("workspace slot is a singleton under concurrent consent; null queue releases only definite rejection", async (t) => {
  const f = await fixture(t),
    [a, b] = await Promise.all([f.confirm(), f.confirm()]);
  await assert.rejects(coordinateHostedRuns({ ...f.ops, queue: async () => null }).start(owner, f.ws.db, a));
  assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_workspace_slot").get()?.n, 0);
  const finished = await Promise.allSettled([f.runtime.start(owner, f.ws.db, a), f.runtime.start(owner, f.ws.db, b)]);
  assert.equal(finished.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(f.dispatches(), 1);
  assert.equal(f.control.sql.prepare("SELECT count(*) n FROM ai_hosted_intents").get()?.n, 1);
});
test("actual /api mounts keep anonymous browser, legacy job key, off flag and wrong account separate", async (t) => {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  const app = await moneyWorker(t, db, sql);
  const get = (path: string, headers: Record<string, string> = {}) =>
    new Request(origin + path, { headers: { Cookie: `wb_session=${app.session}`, ...headers } });
  assert.equal((await app.request(new Request(`${origin}/api/ai/runner/status`))).status, 401);
  assert.deepEqual(await (await app.request(get("/api/ai/runner/status"))).json(), {
    v: 1,
    stage,
    enrolled: false,
    runtime: "off",
    reason: "runtime_off",
    repository: null,
    release_tag: null,
    release_sha: null,
  });
  assert.equal(
    (await app.request(get("/api/ai/runner/status", { "X-Briefing-Account": "wrong@example.invalid" }))).status,
    409,
  );
  assert.equal((await app.request(get("/api/ai/transcripts"))).status, 409);
  const r = jobReq(
    "prepare",
    { v: 1, request_id: crypto.randomUUID(), app_run_id: crypto.randomUUID() },
    { Authorization: "Bearer wbj_synth" },
  );
  assert.equal((await app.request(r.clone())).status, 404);
  const env = {
    CONTROL_DB_URL: "https://control.invalid",
    TURSO_GROUP_TOKEN: "fixture",
    AI_HOSTED_RUNTIME: "enabled",
  } as Env;
  await assert.rejects(handleApi(r, env, new URL(r.url)), (e: Error) => e.message === "Not found.");
  sql.exec("INSERT INTO ai_hosted_workspace_enrollment VALUES(1,'owner','local')");
  assert.equal((await (await app.request(get("/api/ai/runner/status"))).json()).enrolled, true);
});
test("strict start and prepare inputs cannot set identity, candidates, model, or legacy credentials", async (t) => {
  const f = await fixture(t);
  const id = await f.confirm();
  assert.equal((await f.ownerApi(ownerReq("/api/runs/with-ai", { consent_id: id, model: "x" }))).status, 400);
  assert.equal(
    (await f.ownerApi(ownerReq("/api/runs/with-ai", { consent_id: id }, { Origin: "https://elsewhere.invalid" })))
      .status,
    403,
  );
  const body = { v: 1, request_id: crypto.randomUUID(), app_run_id: crypto.randomUUID() };
  for (const headers of [
    { Cookie: "wb_session=synth" },
    { Origin: origin },
    { Authorization: "Bearer wbj_synth" },
    { "X-Briefing-AI-Lease": "synth" },
  ])
    assert.equal((await f.jobApi(jobReq("prepare", body, headers))).status, 403);
  assert.equal((await f.jobApi(jobReq("prepare", { ...body, source_id: "injected" }))).status, 400);
  assert.equal(f.dispatches(), 0);
});

test("abandoning a provisional start fences a late queue in Control before freeing Sync-only", async (t) => {
  const f = await fixture(t),
    id = await f.confirm();
  let entered = () => {},
    release = () => {};
  const atWrite = new Promise<void>((done) => {
      entered = done;
    }),
    resume = new Promise<void>((done) => {
      release = done;
    });
  const original = f.control.db.tx.bind(f.control.db);
  t.mock.method(f.control.db, "tx", async (stmts, guard, mode) => {
    if (stmts.some((s) => s.sql.includes("INSERT INTO ai_hosted_intents"))) {
      entered();
      await resume;
    }
    return original(stmts, guard, mode);
  });
  const waiting = f.runtime.start(owner, f.ws.db, id);
  const held = assert.rejects(waiting);
  await atWrite;
  const path = "/api/runs/with-ai/pending-start";
  const discovered = await (await f.ownerApi(ownerReq(`${path}/by-consent/${id}`))).json(),
    nonce = discovered.pending_start_id;
  assert.equal(typeof nonce, "string");
  assert.deepEqual(await (await f.ownerApi(ownerReq(`${path}/by-consent/${crypto.randomUUID()}`))).json(), {
    pending_start_id: null,
  });
  assert.equal((await f.ownerApi(ownerReq(`${path}/${crypto.randomUUID()}/cancel`, {}))).status, 404);
  assert.equal(f.control.sql.prepare("SELECT count(*) n FROM ai_hosted_start_fences").get()?.n, 0);
  const cleaned = await f.ownerApi(ownerReq(`${path}/${nonce}/cancel`, {}));
  assert.equal(cleaned.status, 200, await cleaned.clone().text());
  assert.deepEqual(await cleaned.json(), { cleared: true, run: null });
  assert.equal(f.control.sql.prepare("SELECT consent_id FROM ai_hosted_start_fences").get()?.consent_id, id);
  assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_workspace_slot").get()?.n, 0);
  f.ws.sql.prepare(insertRun).run("sources_only");
  release();
  await held;
  assert.equal(f.control.sql.prepare("SELECT count(*) n FROM ai_hosted_intents").get()?.n, 0);
  assert.equal(f.control.sql.prepare("SELECT consumed_by_run FROM ai_consent_previews").get()?.consumed_by_run, null);
  assert.equal(f.dispatches(), 0);
  await assert.rejects(f.runtime.start(owner, f.ws.db, id)); // Even after the source-only job drains, old consent stays dead.
  f.ws.sql.exec("UPDATE runs SET state='cancelled'");
  await assert.rejects(f.runtime.start(owner, f.ws.db, id));
  const newId = await f.confirm();
  assert.notEqual(newId, id);
  await f.runtime.start(owner, f.ws.db, newId);
  assert.equal(f.dispatches(), 1);
});

test("if Control queue wins, abandonment returns that run without unlocking or dispatching", async (t) => {
  const f = await fixture(t),
    id = await f.confirm();
  let entered = () => {},
    release = () => {};
  const atWrite = new Promise<void>((done) => {
      entered = done;
    }),
    resume = new Promise<void>((done) => {
      release = done;
    });
  const c = coordinateHostedRuns({
    ...f.ops,
    async queue(p, c) {
      const committed = await f.ops.queue(p, c);
      entered();
      await resume;
      return committed;
    },
  });
  const waiting = assert.rejects(c.start(owner, f.ws.db, id));
  await atWrite;
  const path = "/api/runs/with-ai/pending-start";
  const { pending_start_id: nonce } = await (await f.ownerApi(ownerReq(path))).json();
  assert.equal(typeof nonce, "string");
  const response = await f.ownerApi(ownerReq(`${path}/${nonce}/cancel`, {}));
  const found = await response.json();
  assert.equal(found.cleared, false);
  assert.equal(found.run.state, "held");
  assert.equal(found.run.id, f.control.sql.prepare("SELECT run_id FROM ai_hosted_intents").get()?.run_id);
  assert.equal(f.control.sql.prepare("SELECT count(*) n FROM ai_hosted_start_fences").get()?.n, 0);
  assert.throws(() => f.ws.sql.prepare(insertRun).run("sources_only"));
  const stopped = await f.ownerApi(ownerReq(`/api/runs/with-ai/${found.run.id}/cancel`, {}));
  assert.equal(stopped.status, 200);
  release();
  await waiting;
  assert.equal(f.dispatches(), 0);
});

test("recover exact interrupted Workspace ACK without a Control run, even with send runtime absent", async (t) => {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  const app = await moneyWorker(t, db, sql);
  sql.exec(
    "INSERT INTO ai_runtime_workspaces VALUES('w','owner',0,2); INSERT INTO ai_hosted_workspace_enrollment VALUES(1,'owner','w')",
  );
  // Persisted data is identical when INSERT committed but the Worker's pre-Control acknowledgement was lost.
  const nonce = crypto.randomUUID(),
    consent = crypto.randomUUID();
  sql
    .prepare(
      "INSERT INTO ai_hosted_workspace_slot(singleton,owner_id,workspace_id,consent_id,nonce) VALUES(1,'owner','w',?,?)",
    )
    .run(consent, nonce);
  const path = "/api/runs/with-ai/pending-start",
    cookie = { Cookie: `wb_session=${app.session}` };
  const exact = await app.request(ownerReq(`${path}/by-consent/${consent}`, undefined, cookie));
  assert.equal(exact.status, 200);
  assert.deepEqual(await exact.json(), { pending_start_id: nonce });
  assert.equal(exact.headers.get("cache-control"), "private, no-store");
  assert.equal((await app.request(ownerReq(`${path}/${nonce}/cancel`, {}))).status, 401);
  assert.deepEqual(
    await (await app.request(ownerReq(`/api/runs/with-ai/by-consent/${consent}`, undefined, cookie))).json(),
    { run: null },
  );
  assert.equal((await app.request(ownerReq("/api/runs/with-ai", { consent_id: consent }, cookie))).status, 409);
  assert.equal((await app.request(jobReq("prepare", { v: 1, request_id: nonce, app_run_id: nonce }))).status, 404);
  const cleaned = await app.request(ownerReq(`${path}/${nonce}/cancel`, {}, cookie));
  assert.equal(cleaned.status, 200);
  assert.deepEqual(await cleaned.json(), { cleared: true, run: null });
  assert.deepEqual(await (await app.request(ownerReq(path, undefined, cookie))).json(), { pending_start_id: null });
  assert.throws(() => sql.prepare(insertRun).run("legacy"));
  sql.prepare(insertRun).run("sources_only");
});

test("operator-off recovery reads and cancels the exact Control run without release/source/provider ports", async (t) => {
  const f = await fixture(t),
    id = await f.confirm();
  const { run } = await f.runtime.start(owner, f.ws.db, id);
  const recovery = controlHostedRecovery(f.control.db);
  const off = (r: Request) => handleHostedOwner(r, user, f.ws.db, null, recovery);
  const base = "/api/runs/with-ai";
  assert.equal((await (await off(ownerReq(`${base}/by-consent/${id}`))).json()).run.id, run.id);
  assert.equal((await (await off(ownerReq(`${base}/current`))).json()).run.id, run.id);
  assert.equal((await (await off(ownerReq(`${base}/${run.id}`))).json()).run.state, "pending");
  const another = toUser({ id: "other", email: "other@example.invalid" });
  await assert.rejects(handleHostedOwner(ownerReq(`${base}/${run.id}`), another, f.ws.db, null, recovery));
  assert.equal((await (await off(ownerReq(`${base}/${run.id}/cancel`, {}))).json()).run.state, "cancelled");
  assert.equal((await f.runtime.read(owner, run.id))?.state, "cancelled");
  assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_workspace_slot").get()?.n, 0);
  assert.equal(f.control.sql.prepare("SELECT revoked FROM ai_runtime_grants").get()?.revoked, 1);
  assert.equal(f.dispatches(), 1);
});

test("mounted foreign factory leaves unique enrolled owner's recovery available, but ambiguous Control stays held", async (t) => {
  // Real session routing, two Control owners; a second owner’s verified factory must never
  // participate in serving the first owner’s scoped recovery.
  const f = await fixture(t);
  const id = await f.confirm();
  const { run } = await f.runtime.start(owner, f.ws.db, id);
  const { db, sql } = workspace();
  t.after(() => sql.close());
  const app = await moneyWorker(t, db, sql);
  sql.exec(`INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('other','other@example.invalid','other-db','https://other.invalid','now');
    INSERT INTO ai_runtime_workspaces VALUES('w','owner',0,2),('other-workspace','other',1,1);
    INSERT INTO ai_hosted_workspace_enrollment VALUES(1,'owner','w');`);
  const snapshot = await f.control.db.one("SELECT * FROM ai_hosted_intents WHERE run_id=?", [run.id]);
  assert.ok(snapshot);
  const fields = Object.keys(snapshot);
  sql
    .prepare(`INSERT INTO ai_hosted_intents(${fields.join(",")}) VALUES(${fields.map(() => "?").join(",")})`)
    .run(...Object.values(snapshot));
  sql
    .prepare(
      "INSERT INTO ai_hosted_workspace_slot(singleton,owner_id,workspace_id,consent_id,nonce,run_id) VALUES(1,'owner','w',?,?,?)",
    )
    .run(id, crypto.randomUUID(), run.id);
  const otherSession = crypto.randomUUID();
  sql
    .prepare("INSERT INTO sessions(hash,user_id,created_at,expires_at) VALUES(?,'other','now','9999-01-01')")
    .run(await sha256(otherSession));
  const denied = () => assert.fail("Foreign factory port called");
  const configured: HostedRuntime = {
    ...f.runtime,
    owner: async (id) => (id === "other" ? { ownerId: "other", workspaceId: "other-workspace" } : null),
    status: denied,
    catalog: denied,
    read: denied,
    cancel: denied,
    start: denied,
    pendingStart: denied,
    clearPendingStart: denied,
    current: denied,
    byConsent: denied,
  };
  const env = {
    CONTROL_DB_URL: "https://control.invalid",
    TURSO_GROUP_TOKEN: "fixture",
    AI_HOSTED_RUNTIME: "enabled",
  } as Env;
  const req = async (path: string, data?: object, session = app.session) => {
    const r = ownerReq(path, data, { Cookie: `wb_session=${session}` });
    try {
      return await handleApi(r, env, new URL(r.url), undefined, configured);
    } catch (e) {
      return errorResponse(e);
    }
  };
  const base = "/api/runs/with-ai";
  assert.equal((await (await req("/api/ai/runner/status")).json()).runtime, "off");
  assert.equal((await req(`${base}/${run.id}`, undefined, otherSession)).status, 404);
  assert.equal((await req(`${base}/${run.id}/cancel`, {}, otherSession)).status, 404);
  assert.equal((await (await req(`${base}/by-consent/${id}`)).json()).run.id, run.id);
  assert.equal((await req(base, { consent_id: id })).status, 409);
  sql.exec("INSERT INTO ai_runtime_workspaces VALUES('ambiguous','owner',0,1)");
  assert.equal((await req(`${base}/${run.id}`)).status, 404);
  assert.equal((await req(`${base}/${run.id}/cancel`, {})).status, 404);
  assert.equal(sql.prepare("SELECT state FROM ai_hosted_intents").get()?.state, "active");
  sql.exec("DELETE FROM ai_runtime_workspaces WHERE workspace_id='ambiguous'");
  assert.deepEqual((await (await req(`${base}/${run.id}/cancel`, {})).json()).run, {
    id: run.id,
    stage,
    state: "cancelled",
  });
});

test("the authorized catalog names only a bound preset actually available to choose", async (t) => {
  const f = await fixture(t);
  const path = "/api/ai/transcripts";
  assert.equal((await (await f.ownerApi(ownerReq(path))).json()).bound_preset_id, preset);
  const stale = {
    ...f.runtime,
    catalog: async () => ({
      sources: [],
      presets: [{ id: preset, name: "Another preset" }],
      bound_preset_id: crypto.randomUUID(),
    }),
  };
  const lookup = await handleHostedOwner(ownerReq(path), user, f.ws.db, stale);
  assert.equal((await lookup.json()).bound_preset_id, null);
});
