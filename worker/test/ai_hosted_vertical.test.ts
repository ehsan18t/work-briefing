// No outside services, secrets, jobs, deployment or real data. Only transport, operator-supplied
// capabilities and Db Hrana I/O are substituted; real HTTP, SQL, runner and application code remain.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { type TestContext, test } from "node:test";
import cases from "../../tests/fixtures/ai/worker_transcript_cases.json" with { type: "json" };
import { type HostedInstallation, hostedForEnvironment } from "../src/ai_runtime_factory.ts";
import { aiCredentialPurpose } from "../src/ai_settings.ts";
import { handleApi } from "../src/api.ts";
import { b64url, seal, sha256 } from "../src/crypto.ts";
import { Db, type Stmt } from "../src/db.ts";
import { errorResponse } from "../src/http.ts";
import { migrations } from "../src/migrations.gen.ts";
import { workspace } from "./money_fixture.ts";

const origin = "https://work-briefing.ahsan-khan.workers.dev",
  repo = "fixture/only",
  sha = "a".repeat(40),
  tag = "test1",
  base = `https://api.github.com/repos/${repo}`;
const owner = { ownerId: "fixture", workspaceId: "space" },
  future = 4_000_000_000_000,
  row = cases[0]?.row;
const classes = ["transcripts", "identity", "project_vocabulary"],
  stage = "transcript_extraction";
const reply = JSON.stringify({
  file_id: row.file_id,
  summary: "Fixture meeting",
  decisions: [],
  my_action_items: [],
  waiting_on_others: [],
  open_questions: [],
});
type Case =
  | "normal"
  | "unknown"
  | "scope"
  | "receipt-loss"
  | "cancel-before"
  | "after-apply"
  | "off-before-apply"
  | "permit-race"
  | "tampered-receipt"
  | "wrong-claim";
type Frame = { path: string; headers: Record<string, string>; body: Record<string, unknown>; result?: string };
async function setup(t: TestContext, scenario: Case = "normal") {
  const control = workspace(),
    ws = workspace();
  t.after(() => {
    control.sql.close();
    ws.sql.close();
  });
  for (const m of migrations.control) for (const s of m.statements) control.sql.exec(s);
  let subrequests = 0;
  for (const f of [control, ws])
    for (const k of ["many", "all", "one", "run", "tx"] as const) {
      const original = f.db[k].bind(f.db);
      t.mock.method(f.db, k, (...args: never[]) => {
        subrequests++;
        return (original as (...args: never[]) => unknown)(...args);
      });
    }
  const session = crypto.randomUUID(),
    vault = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const signing = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256", length: 256 }, false, [
    "sign",
    "verify",
  ]);
  const rsa = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    false,
    ["sign", "verify"],
  );
  const lock = readFileSync("release/hosted-ai.sha256", "utf8"),
    workflow = ".github/workflows/hosted-ai.yml",
    wf = readFileSync(workflow, "utf8"),
    digest = `sha256:${await sha256(lock)}`;
  const release = { repo, repositoryId: "10", releaseId: "20", commitSha: sha, releaseDigest: digest, tag };
  const subject = `repo:fixture@30/only@10:ref:refs/tags/${tag}`;
  const epoch = Math.floor(Date.now() / 1000),
    h = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  async function tokenFor(githubRun = 41) {
    const jwt =
      h({ alg: "RS256", typ: "JWT", kid: "fixture" }) +
      "." +
      h({
        iss: "https://token.actions.githubusercontent.com",
        aud: `${origin}/ai/runner`,
        sub: subject,
        repository_id: "10",
        workflow_ref: `${repo}/${workflow}@refs/tags/${tag}`,
        workflow_sha: sha,
        sha,
        ref: `refs/tags/${tag}`,
        event_name: "workflow_dispatch",
        check_run_id: "5",
        run_id: String(githubRun),
        run_attempt: "1",
        iat: epoch - 5,
        nbf: epoch - 5,
        exp: epoch + 300,
      });
    return (
      jwt +
      "." +
      b64url(
        new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", rsa.privateKey, new TextEncoder().encode(jwt))),
      )
    );
  }
  const token = await tokenFor();
  const preset = crypto.randomUUID(),
    connections = [crypto.randomUUID(), crypto.randomUUID()];
  const cs = control.sql;
  cs.exec(`PRAGMA foreign_keys=ON;
 INSERT INTO users(id,email,name,db_name,db_url,created_at) VALUES('fixture','fixture@example.invalid','Fixture','space','https://workspace.invalid','today');
 INSERT INTO ai_settings_versions VALUES('fixture',2);INSERT INTO ai_runtime_workspaces VALUES('space','fixture',1,9);
 INSERT INTO ai_hosted_installations VALUES('space',1,'${repo}','10','20','${tag}','${sha}','${digest}','${origin}/ai/runner',2,6000,${future});
 INSERT INTO ai_presets VALUES('fixture','${preset}','Fixture order',4,0);INSERT INTO ai_bindings VALUES('fixture','interactive','transcript_extraction','${preset}',1);`);
  cs.prepare("INSERT INTO sessions(hash,user_id,created_at,expires_at) VALUES(?,'fixture','today','9999-01-01')").run(
    await sha256(session),
  );
  for (const [i, id] of connections.entries()) {
    cs.prepare("INSERT INTO ai_connections VALUES('fixture',?,?,?,?,?,NULL,1,0,2,1,3)").run(
      id,
      `route ${i}`,
      i ? "deepseek" : "gemini",
      i ? "chat_completions" : "generate_content",
      i ? "deepseek-flash" : "gemini-helium",
    );
    cs.prepare("INSERT INTO ai_credentials VALUES('fixture',?,1,1,?)").run(
      id,
      await seal(vault, aiCredentialPurpose("fixture", id, 1, 1), `synthetic-${i}`),
    );
    cs.prepare("INSERT INTO ai_preset_routes VALUES('fixture',?,?,?)").run(preset, i, id);
    cs.prepare(
      "INSERT INTO ai_runtime_approvals VALUES('fixture',?,'pool','data','budget',5,1,2,1,3,'known_nonbillable',?)",
    ).run(id, JSON.stringify(classes));
    cs.prepare("INSERT INTO ai_hosted_route_bounds VALUES('fixture',?,5,?,1,40960,100,2000,8000)").run(id, future);
  }
  ws.sql.exec("PRAGMA foreign_keys=ON; INSERT INTO ai_hosted_workspace_enrollment VALUES(1,'fixture','space')");
  ws.sql.prepare("UPDATE settings SET version=?,data_json=? WHERE id=1").run(row.version, row.data_json);
  ws.sql
    .prepare("INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,updated_at) VALUES(?,?,?,?,'today')")
    .run(row.file_id, row.title, row.modified_time, row.raw_markdown);
  cs.prepare("INSERT INTO ai_preview_authority_heads VALUES('fixture','space',?,1,?)").run(row.file_id, future);
  cs.prepare("INSERT INTO ai_transcript_owner_heads VALUES('space','fixture',1,9,?,?,?)").run(
    row.version,
    await sha256(row.data_json),
    "a".repeat(64),
  );
  cs.prepare(
    "INSERT INTO ai_verified_transcripts VALUES('fixture','space',?,1,1,9,?,'12','folder',?,?,?,'fixture-proof')",
  ).run(
    row.file_id,
    row.modified_time,
    await sha256(row.raw_markdown),
    await sha256(row.title),
    JSON.stringify(["transcripts"]),
  );
  // Real session lookup + isolated Workspace and Control stores. Abort all unspecified transports.
  const local = (db: Db) => {
    switch ((db as unknown as { endpoint: string }).endpoint) {
      case "https://control.invalid/v2/pipeline":
        return control.db;
      case "https://workspace.invalid/v2/pipeline":
        return ws.db;
      default:
        throw Error("unknown DB");
    }
  };
  t.mock.method(Db.prototype, "many", function (this: Db, s: Stmt[]) {
    return local(this).many(s);
  });
  t.mock.method(Db.prototype, "tx", function (this: Db, s: Stmt[], g?: Stmt, m?: "read" | "write") {
    return local(this).tx(s, g, m);
  });
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network"));
  let dispatches = 0;
  const sends: string[] = [];
  const repoInfo = { id: 10, full_name: repo, owner: { id: 30 } },
    rp = "/actions/runs/41",
    check = "/check-runs/5";
  const run = {
    id: 41,
    run_attempt: 1,
    event: "workflow_dispatch",
    head_sha: sha,
    head_branch: tag,
    status: "in_progress",
    path: workflow,
    repository: repoInfo,
    head_repository: repoInfo,
    check_suite_id: 9,
  };
  const content = (path: string, body: string) => ({ type: "file", path, encoding: "base64", content: btoa(body) });
  const responses: Record<string, unknown> = {
    "": repoInfo,
    [`/releases/tags/${tag}`]: {
      id: 20,
      tag_name: tag,
      immutable: true,
      draft: false,
      published_at: "2026-01-01T00:00:00Z",
    },
    [`/git/ref/tags/${tag}`]: { ref: `refs/tags/${tag}`, object: { type: "commit", sha } },
    [rp]: run,
    [`${rp}/attempts/1/jobs?per_page=2`]: {
      total_count: 1,
      jobs: [
        {
          run_id: 41,
          head_sha: sha,
          run_url: base + rp,
          name: "hosted-transcript-v1",
          status: "in_progress",
          labels: ["ubuntu-24.04"],
          steps: [
            { name: "Checkout frozen release", status: "completed", conclusion: "success" },
            { name: "Verify release files", status: "completed", conclusion: "success" },
            { name: "Run isolated collector", status: "in_progress" },
          ],
          check_run_url: base + check,
        },
      ],
    },
    [check]: {
      id: 5,
      name: "hosted-transcript-v1",
      head_sha: sha,
      status: "in_progress",
      check_suite: { id: 9 },
      app: { slug: "github-actions" },
    },
    [`/contents/release/hosted-ai.sha256?ref=${sha}`]: content("release/hosted-ai.sha256", lock),
    [`/contents/${workflow}?ref=${sha}`]: content(workflow, wf),
  };
  const response = (url: string, data: unknown, status = 200) => {
    const r = new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
    Object.defineProperty(r, "url", { value: url });
    return r;
  };
  const config: HostedInstallation = {
    enrollment: "hosted-transcript-v1",
    origin,
    principal: owner,
    installationGeneration: 1,
    control: control.db,
    subrequestLimit: 50,
    release,
    githubOwnerId: "30",
    subject,
    workspace: async (p) => ({ ...p, db: ws.db }),
    source: {
      credentials: async () => null,
      google: async () => assert.fail("read-only material should already be attested"),
      classify: async () => null,
    },
    githubToken: async () => "fixture",
    github: async (url, init) => {
      subrequests++;
      assert.ok(url === base || url.startsWith(`${base}/`));
      const path = url.slice(base.length);
      if (init.method === "POST") {
        assert.equal(path, "/actions/workflows/hosted-ai.yml/dispatches");
        dispatches++;
        const githubRun = 40 + dispatches;
        const newPath = `/actions/runs/${githubRun}`;
        responses[newPath] = { ...run, id: githubRun };
        responses[`${newPath}/attempts/1/jobs?per_page=2`] = {
          total_count: 1,
          jobs: [
            {
              ...(responses[`${rp}/attempts/1/jobs?per_page=2`] as { jobs: object[] }).jobs[0],
              run_id: githubRun,
              run_url: base + newPath,
            },
          ],
        };
        return response(url, {
          workflow_run_id: githubRun,
          run_url: base + newPath,
          html_url: `https://github.com/${repo}${newPath}`,
        });
      }
      assert.ok(Object.hasOwn(responses, path));
      return response(url, responses[path]);
    },
    keySnapshot: () => ({
      issuer: "https://token.actions.githubusercontent.com",
      validFrom: Date.now() - 300,
      expiresAt: Date.now() + 60000,
      keys: new Map([["fixture", rsa.publicKey]]),
    }),
    credentialKeyVersion: 1,
    credentialKey: (v) => (v === 1 ? vault : null),
    signingVersion: 1,
    signingKey: async (v) => (v === 1 ? signing : null),
    terms: async () => ({ poolLabel: "Fixture nonbillable pool", upstreamLabel: "Fixture provider" }),
    provider: async (url, init) => {
      subrequests++;
      assert.equal(init.method, "POST");
      sends.push(new URL(url).hostname);
      if (new URL(url).hostname === "generativelanguage.googleapis.com") {
        if (scenario === "unknown") throw Error("lost");
        return response(url, { error: { code: 503, status: "UNAVAILABLE", message: "fixture" } }, 503);
      }
      assert.equal(new URL(url).hostname, "api.deepseek.com");
      return response(url, { choices: [{ finish_reason: "stop", message: { role: "assistant", content: reply } }] });
    },
  };
  const env = {
    CONTROL_DB_URL: "https://control.invalid",
    TURSO_GROUP_TOKEN: "fixture",
    AI_HOSTED_RUNTIME: "enabled",
  } as unknown as Env;
  let allowSignedRead = true;
  const tx = ws.db.tx.bind(ws.db),
    all = ws.db.all.bind(ws.db);
  ws.db.all = async (q, args) => {
    if (!allowSignedRead && q.includes("JOIN ai_hosted_transcript_effects"))
      throw Error("fixture lost Workspace access");
    return all(q, args);
  };
  ws.db.tx = async (stmts, g, mode) => {
    const applying = stmts.some((s) => s.sql.includes("INSERT INTO ai_hosted_transcript_effects"));
    if (applying && (scenario === "permit-race" || scenario === "off-before-apply")) {
      const i = cs.prepare("SELECT run_id FROM ai_hosted_apply_permits WHERE state='pending'").get();
      assert.ok(i?.run_id);
      assert.throws(
        () =>
          cs
            .prepare(
              "UPDATE ai_runtime_workspaces SET authorization_generation=authorization_generation+1 WHERE workspace_id='space'",
            )
            .run(),
        /pending hosted apply/,
      );
      if (scenario === "off-before-apply") (env as Env & { AI_HOSTED_RUNTIME: string }).AI_HOSTED_RUNTIME = "paused";
      const cancelled = await ownerReq(`/api/runs/with-ai/${i.run_id}/cancel`, {});
      assert.equal(cancelled.status, 200);
      assert.equal(cs.prepare("SELECT state FROM ai_hosted_apply_permits").get()?.state, "barrier");
    }
    const result = await tx(stmts, g, mode);
    if (applying && scenario === "after-apply") {
      allowSignedRead = false;
      throw Error("fixture lost commit ACK");
    }
    if (applying && scenario === "tampered-receipt")
      ws.sql.exec(
        "UPDATE ai_hosted_transcript_receipts SET mac=CASE WHEN substr(mac,1,1)='A' THEN 'B' ELSE 'A' END||substr(mac,2)",
      );
    return result;
  };
  const runtime = await hostedForEnvironment(env, async () => config);
  assert.ok(runtime);
  async function api(req: Request) {
    try {
      return await handleApi(req, env, new URL(req.url), undefined, runtime);
    } catch (e) {
      return errorResponse(e);
    }
  }
  async function ownerReq(path: string, data?: object) {
    const before = subrequests;
    const result = await api(
      new Request(origin + path, {
        method: data ? "POST" : "GET",
        headers: {
          Cookie: `wb_session=${session}`,
          "Content-Type": "application/json",
          "X-Requested-With": "briefing",
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      }),
    );
    assert.ok(subrequests - before <= 50, `owner ${path} exceeded free request limit: ${subrequests - before}`);
    return result;
  }
  async function confirmCurrent() {
    const preview = await ownerReq("/api/ai/preview", { source_id: row.file_id, stage });
    assert.ok(preview.ok, await preview.clone().text());
    const v = await preview.json();
    const confirm = await ownerReq("/api/ai/consents", {
      preview_id: v.preview_id,
      confirm: true,
      paid: false,
      approved_connection_ids: connections,
      approved_data_classes: v.required_data_classes,
    });
    assert.ok(confirm.ok, await confirm.clone().text());
    return (await confirm.json()).consent_id as string;
  }
  async function start() {
    const prev = dispatches;
    const consent = await confirmCurrent();
    const started = await ownerReq("/api/runs/with-ai", { consent_id: consent });
    assert.equal(started.status, 201, await started.clone().text());
    const id = (await started.json()).run.id;
    const replay = await ownerReq("/api/runs/with-ai", { consent_id: consent });
    assert.equal((await replay.json()).run.id, id);
    assert.equal(dispatches, prev + 1);
    return id as string;
  }
  return {
    start,
    confirmCurrent,
    ownerReq,
    cs,
    ws,
    runtime,
    token,
    tokenFor,
    sends,
    api,
    config,
    env,
    usage: () => subrequests,
    restore: () => {
      allowSignedRead = true;
    },
  };
}
async function runPeer(f: Awaited<ReturnType<typeof setup>>, id: string, scenario: Case, token = f.token) {
  const proc = spawn("python3", ["-m", "tests.fixtures.ai.hosted_http_peer"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH, PYTHONPATH: ".", PYTHONDONTWRITEBYTECODE: "1" },
    timeout: 10000,
  });
  const exit = new Promise<number | null>((res, rej) => {
    proc.once("error", rej);
    proc.once("exit", res);
  });
  const lines = createInterface({ input: proc.stdout });
  let errors = "";
  proc.stderr.on("data", (s) => {
    errors += String(s).slice(0, 200);
  });
  proc.stdin.write(`${JSON.stringify({ run: id, token })}\n`);
  let result: string | undefined, proof: Record<string, unknown> | undefined;
  const paths: string[] = [];
  let template: Frame | undefined;
  try {
    for await (const line of lines) {
      const m = JSON.parse(line) as Frame;
      if (m.result) {
        result = m.result;
        break;
      }
      assert.ok(line.length < 32000);
      paths.push(m.path);
      assert.ok(paths.length <= 5);
      const execute = m.path.endsWith("/execute");
      if (execute) {
        if (scenario === "scope")
          f.ws.sql.prepare("UPDATE transcripts SET title='changed after prepare' WHERE file_id=?").run(row.file_id);
        if (scenario === "cancel-before") {
          const cancel = await f.ownerReq(`/api/runs/with-ai/${id}/cancel`, {});
          assert.equal(cancel.status, 200);
        }
        if (scenario === "wrong-claim") m.body.claim_generation = 99;
        template = structuredClone(m);
      }
      const used = f.usage();
      const res = await f.api(
        new Request(origin + m.path, { method: "POST", headers: m.headers, body: JSON.stringify(m.body) }),
      );
      if (scenario === "normal")
        assert.ok(f.usage() - used <= 45, "golden HTTP request exceeded free Worker I/O headroom");
      assert.ok(
        res.ok || scenario === "wrong-claim" || scenario === "cancel-before",
        `unexpected ${m.path}, ${res.status}: ${await res.clone().text()}`,
      );
      const body = await res.json();
      assert.ok(!JSON.stringify(body).includes("Fixture meeting"), "raw accepted reply in job RPC");
      assert.notEqual(body.kind, "accepted");
      if (body.kind === "completed") proof = body.proof;
      proc.stdin.write(`${JSON.stringify(execute && scenario === "receipt-loss" ? null : body)}\n`);
    }
  } finally {
    proc.stdin.end();
    lines.close();
    if (!result) proc.kill();
  }
  assert.equal(await exit, 0, errors);
  assert.ok(result);
  return { result, paths, proof, template };
}
for (const mode of [
  "normal",
  "unknown",
  "scope",
  "receipt-loss",
  "cancel-before",
  "wrong-claim",
  "after-apply",
  "permit-race",
  "tampered-receipt",
] as const) {
  test(`real two-DB Worker and Python collector: ${mode}`, async (t) => {
    const f = await setup(t, mode);
    assert.deepEqual(f.sends, []);
    const run = await f.start();
    const res = await runPeer(f, run, mode);
    assert.ok(
      res.paths.some((p) => p.endsWith("/execute")),
      JSON.stringify(res.paths),
    );
    if (mode === "after-apply") {
      assert.equal(f.cs.prepare("SELECT state FROM ai_hosted_apply_permits").get()?.state, "pending");
      f.restore();
    }
    const status = await f.ownerReq(`/api/runs/with-ai/${run}`);
    assert.equal(status.status, 200);
    const v = await status.json();
    const count = (table: string) => Number(f.ws.sql.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
    if (mode === "normal" || mode === "receipt-loss" || mode === "after-apply") {
      assert.equal(res.result, mode === "normal" ? "complete" : "held");
      assert.equal(v.run.state, "complete");
      assert.equal(count("ai_hosted_transcript_effects"), 1);
      const accepted = f.cs
        .prepare(
          "SELECT t.* FROM ai_hosted_transcript_attempts t JOIN ai_runtime_attempts a USING(attempt_id) WHERE a.status='checkpointed'",
        )
        .get();
      assert.ok(accepted);
      if (mode !== "after-apply")
        assert.deepEqual(res.proof, {
          recipe: "transcript.extract.legacy-yaml:v1",
          message_sha256: accepted.render_digest,
          settings_version: row.version,
          reply_sha256: await sha256(reply),
        });
      assert.equal(f.cs.prepare("SELECT state FROM ai_hosted_apply_permits").get()?.state, "proved");
    } else {
      assert.notEqual(res.result, "complete");
      assert.notEqual(v.run.state, "complete");
      assert.equal(count("ai_hosted_transcript_effects"), mode === "tampered-receipt" ? 1 : 0);
    }
    const before = [...f.sends];
    assert.equal(
      before.length,
      mode === "unknown" ? 1 : ["scope", "cancel-before", "wrong-claim"].includes(mode) ? 0 : 2,
    );
    if (res.template) {
      const m = res.template;
      await f.api(new Request(origin + m.path, { method: "POST", headers: m.headers, body: JSON.stringify(m.body) }));
    }
    assert.deepEqual(f.sends, before, "replayed job must never call an upstream again");
  });
}
test("no activation by env alone or missing dedicated key; empty/paid-only pool cannot dispatch", async (t) => {
  const f = await setup(t);
  assert.equal(await hostedForEnvironment(f.env), null);
  assert.equal(await hostedForEnvironment({}, async () => f.config), null);
  const noKey = await hostedForEnvironment(f.env, async () => ({ ...f.config, signingKey: async () => null }));
  assert.ok(noKey);
  assert.equal((await noKey.status(owner)).runtime, "paused");
  f.cs.exec("UPDATE ai_runtime_approvals SET billing='paid'");
  assert.equal((await f.runtime.status(owner)).runtime, "paused");
  const r = await f.ownerReq("/api/ai/preview", { source_id: row.file_id, stage });
  assert.equal(r.status, 409);
  assert.deepEqual(f.sends, []);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_dispatch_intents").get()?.n, 0);
});
test("catalog shows only a real scoped current binding; out-of-budget installation cannot run", async (t) => {
  const f = await setup(t);
  const catalog = await (await f.ownerReq("/api/ai/transcripts")).json();
  assert.equal(catalog.sources[0]?.id, row.file_id);
  assert.equal(catalog.bound_preset_id, catalog.presets[0]?.id);
  f.cs.exec("UPDATE ai_bindings SET preset_id=NULL");
  assert.equal((await (await f.ownerReq("/api/ai/transcripts")).json()).bound_preset_id, null);
  f.ws.sql.prepare("UPDATE transcripts SET title='unapproved replacement' WHERE file_id=?").run(row.file_id);
  assert.deepEqual((await (await f.ownerReq("/api/ai/transcripts")).json()).sources, []);
  f.cs.exec("UPDATE ai_hosted_installations SET max_attempts=16");
  assert.equal((await f.runtime.status(owner)).runtime, "paused");
  f.cs.exec("UPDATE ai_hosted_installations SET max_attempts=2,generation=2");
  assert.equal((await f.runtime.status(owner)).runtime, "paused");
  const rotated = await hostedForEnvironment(f.env, async () => ({ ...f.config, installationGeneration: 2 }));
  assert.equal((await rotated?.status(owner))?.runtime, "ready");
  assert.deepEqual(f.sends, []);
});

test("completed source is excluded from new preview/start, but its genuinely revised source can complete under the same request budget", async (t) => {
  const f = await setup(t);
  const stale = await f.confirmCurrent();
  const first = await f.start();
  assert.equal((await runPeer(f, first, "normal")).result, "complete");
  assert.deepEqual((await (await f.ownerReq("/api/ai/transcripts")).json()).sources, []);
  const replay = await f.ownerReq("/api/ai/preview", { source_id: row.file_id, stage });
  assert.equal(replay.status, 404);
  const oldAndStillConfirmed = await f.ownerReq("/api/runs/with-ai", { consent_id: stale });
  assert.equal(oldAndStillConfirmed.status, 409);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_dispatch_intents").get()?.n, 1);
  assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_workspace_slot WHERE run_id IS NULL").get()?.n, 0);
  // Simulate independently verified new Drive version and exact Workspace row.
  const revised = "2026-12-10T01:30:00Z";
  f.cs.exec("UPDATE ai_preview_authority_heads SET generation=generation+1;");
  f.cs
    .prepare(
      "UPDATE ai_verified_transcripts SET head_generation=head_generation+1, drive_version='13',source_revision=? WHERE source_id=?",
    )
    .run(revised, row.file_id);
  f.ws.sql.prepare("UPDATE transcripts SET modified_time=? WHERE file_id=?").run(revised, row.file_id);
  assert.equal((await (await f.ownerReq("/api/ai/transcripts")).json()).sources[0]?.id, row.file_id);
  const second = await f.start();
  assert.notEqual(second, first);
  assert.equal((await runPeer(f, second, "normal", await f.tokenFor(42))).result, "complete");
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_dispatch_intents").get()?.n, 2);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_attempts WHERE status='checkpointed'").get()?.n, 2);
  assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_transcript_effects").get()?.n, 2);
});

for (const point of ["off-before-apply", "after-apply"] as const) {
  test(`paused authenticated cancel closes only the writer interlock: ${point}`, async (t) => {
    const f = await setup(t, point);
    const id = await f.start();
    assert.equal((await runPeer(f, id, point)).result, "held");
    if (point === "after-apply") {
      assert.equal(f.cs.prepare("SELECT state FROM ai_hosted_apply_permits").get()?.state, "pending");
      (f.env as Env & { AI_HOSTED_RUNTIME: string }).AI_HOSTED_RUNTIME = "paused";
    }
    for (let i = 0; i < 2; i++) {
      const res = await f.ownerReq(`/api/runs/with-ai/${id}/cancel`, {});
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal((await res.json()).run.state, "cancelled");
      assert.equal(f.cs.prepare("SELECT state FROM ai_hosted_apply_permits").get()?.state, "barrier");
    }
    assert.equal(f.ws.sql.prepare("SELECT mode,cancelled FROM ai_hosted_workspace_slot").get()?.cancelled, 1);
    assert.equal(
      f.ws.sql.prepare("SELECT COUNT(*) n FROM ai_hosted_transcript_effects").get()?.n,
      point === "after-apply" ? 1 : 0,
    );
    assert.equal(
      f.cs.prepare("SELECT count(*) n FROM ai_runtime_work_holds").get()?.n,
      1,
      "closed interlock cannot release unsure attempt",
    );
    assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_source_holds").get()?.n, 1);
    f.cs
      .prepare(
        "UPDATE ai_runtime_workspaces SET authorization_generation=authorization_generation+1 WHERE workspace_id='space'",
      )
      .run();
    assert.equal(
      f.cs.prepare("SELECT authorization_generation FROM ai_runtime_workspaces").get()?.authorization_generation,
      10,
    );
    assert.equal(f.sends.length, 2);
  });
}
