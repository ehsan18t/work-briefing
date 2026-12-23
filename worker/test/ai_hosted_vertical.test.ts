// No outside services, secrets, jobs, deployment or real data. Only transport, operator-supplied
// capabilities and Db Hrana I/O are substituted; real HTTP, SQL, runner and application code remain.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { type TestContext, test } from "node:test";
import cases from "../../tests/fixtures/ai/worker_transcript_cases.json" with { type: "json" };
import {
  delegationPurpose,
  operatorInstallation,
  operatorRecoverHostedReceipt,
} from "../src/ai_hosted_installation.ts";
import { type HostedInstallation, hostedForEnvironment } from "../src/ai_runtime_factory.ts";
import { aiCredentialPurpose } from "../src/ai_settings.ts";
import { sourcePublication } from "../src/ai_source_publication.ts";
import { handleApi } from "../src/api.ts";
import { b64url, seal, sha256 } from "../src/crypto.ts";
import { Db, DbError, type Stmt } from "../src/db.ts";
import { errorResponse } from "../src/http.ts";
import worker from "../src/index.ts";
import { migrations } from "../src/migrations.gen.ts";
import { GOOGLE_SCOPES } from "../src/settings.ts";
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
  decisions: ["Use the amber option"],
  my_action_items: [{ task: "Bring samples", owner: "Noa", quote: "Noa: I'll bring samples." }],
  waiting_on_others: [],
  open_questions: [],
});
type Case =
  | "normal"
  | "full-bootstrap"
  | "full-bootstrap-after-apply"
  | "unknown"
  | "scope"
  | "receipt-loss"
  | "cancel-before"
  | "after-apply"
  | "retire-ack-loss"
  | "drive-deny-before"
  | "drive-revised-after-503"
  | "drive-deny-apply"
  | "drive-ticket-race"
  | "off-before-apply"
  | "permit-race"
  | "tampered-receipt"
  | "wrong-claim";
type Frame = { path: string; headers: Record<string, string>; body: Record<string, unknown>; result?: string };
async function setup(t: TestContext, scenario: Case = "normal", otherDb?: Db) {
  const useBootstrap = scenario === "full-bootstrap" || scenario === "full-bootstrap-after-apply";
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
  const receiptBytes = crypto.getRandomValues(new Uint8Array(32)),
    receiptKey = b64url(receiptBytes);
  const signing = await crypto.subtle.importKey("raw", receiptBytes, { name: "HMAC", hash: "SHA-256" }, false, [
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
 INSERT INTO users(id,email,name,db_name,db_url,created_at) VALUES('fixture','fixture@example.invalid','Fixture','space','https://fixture-ws.turso.io','today');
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
  const googleKey = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const googleGrant = await seal(googleKey, "google:fixture", "fixture-refresh-delegation");
  const scopes = [...(GOOGLE_SCOPES.drive_transcripts ?? [])].sort().join(" ");
  const bind = async (generation: number) =>
    cs
      .prepare(`INSERT INTO ai_hosted_google_bindings(owner_id,workspace_id,ticket,account_id,grant_sha,scopes_sha,google_generation,grant_enc,grant_scopes,install_generation,auth_generation)
   VALUES('fixture','space',?,'stable-account',?,?,1,?,?,?,9)`)
      .run(crypto.randomUUID(), await sha256(googleGrant), await sha256(scopes), googleGrant, scopes, generation);
  await bind(1);
  // Binding changes expire older heads. This synthetic owner already completed fresh publication.
  cs.prepare("UPDATE ai_preview_authority_heads SET generation=1,valid_until_ms=? WHERE source_id=?").run(
    future,
    row.file_id,
  );
  cs.prepare("INSERT INTO ai_transcript_owner_heads VALUES('space','fixture',1,9,?,?,?)").run(
    row.version,
    await sha256(row.data_json),
    await sha256("stable-account"),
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
      case "https://fixture-control.turso.io/v2/pipeline":
        return control.db;
      case "https://fixture-ws.turso.io/v2/pipeline":
        return ws.db;
      case "https://other-ws.turso.io/v2/pipeline":
        if (otherDb) return otherDb;
    }
    throw Error("unknown DB");
  };
  t.mock.method(Db.prototype, "many", async function (this: Db, s: Stmt[]) {
    try {
      const target = local(this);
      if (target === ws.db && !allowSignedRead && s.some((x) => x.sql.includes("JOIN ai_hosted_transcript_effects"))) {
        subrequests++;
        throw Error("fixture lost protected Workspace read");
      }
      return await target.many(s);
    } catch (e) {
      // Match the actual Hrana adapter's wrapping of SQL constraint/trigger rejection.
      if (e instanceof Error && e.message.includes("Hosted enrollment or active slot prevents refresh"))
        throw new DbError(e.message);
      throw e;
    }
  });
  t.mock.method(Db.prototype, "tx", function (this: Db, s: Stmt[], g?: Stmt, m?: "read" | "write") {
    return local(this).tx(s, g, m);
  });
  const baseControlTx = control.db.tx.bind(control.db);
  control.db.tx = async (s, g, m) => {
    if (scenario === "drive-ticket-race" && s.some((x) => x.sql.includes("INSERT INTO ai_runtime_units"))) {
      cs.prepare("UPDATE ai_hosted_google_bindings SET ticket=? WHERE workspace_id='space'").run(crypto.randomUUID());
    }
    return baseControlTx(s, g, m);
  };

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
  const googleIO = { token: 0, metadata: 0 };
  const googleEnv = { APP_KEY: googleKey, GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture-secret" } as Env;
  const googleFetch = async (url: string, init: RequestInit) => {
    subrequests++;
    if (url === "https://oauth2.googleapis.com/token") {
      googleIO.token++;
      assert.equal(init.method, "POST");
      assert.ok(init.body instanceof URLSearchParams);
      assert.equal(init.body.get("refresh_token"), "fixture-refresh-delegation");
      return response(url, { access_token: "fixture-drive-token", expires_in: 90, scope: scopes });
    }
    const m = /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([A-Za-z0-9_-]+)\?/.exec(url);
    assert.ok(m?.[1], url);
    assert.equal(init.method, "GET");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer fixture-drive-token");
    googleIO.metadata++;
    if (scenario === "drive-deny-before" || (scenario === "drive-deny-apply" && googleIO.metadata === 3))
      return response(url, { error: "forbidden" }, 403);
    const v = cs
      .prepare("SELECT source_revision,drive_version,folder_id FROM ai_verified_transcripts WHERE source_id=?")
      .get(m[1]);
    assert.ok(v);
    return response(url, {
      id: m[1],
      trashed: false,
      mimeType: "application/vnd.google-apps.document",
      parents: [v.folder_id],
      modifiedTime: v.source_revision,
      version: scenario === "drive-revised-after-503" && googleIO.metadata >= 2 ? "777" : v.drive_version,
      capabilities: { canDownload: true },
    });
  };
  const makeCurrent = () => sourcePublication(googleEnv, async () => null, googleFetch).current;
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
    currentSource: makeCurrent(),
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
    CONTROL_DB_URL: "https://fixture-control.turso.io",
    TURSO_GROUP_TOKEN: "fixture",
    AI_HOSTED_RUNTIME: "enabled",
  } as unknown as Env;
  const measured: { path: string; cost: number }[] = [];
  let issuerFetches = 0;
  if (useBootstrap) {
    for (const [store, kind] of [
      [control, "control"],
      [ws, "workspace"],
    ] as const) {
      store.sql.exec(
        "CREATE TABLE _migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL)",
      );
      for (const m of migrations[kind])
        store.sql.prepare("INSERT INTO _migrations VALUES(?,?,'today')").run(m.version, m.name);
    }
    const wrapper = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const controlToken = "fixture_narrow_hosted_control";
    const identity = { ...owner, dbUrl: "https://fixture-ws.turso.io", generation: 1, release };
    const evidence = {
      v: 1,
      ...identity,
      origin,
      controlUrl: "https://fixture-control.turso.io",
      authorizationGeneration: 9,
      workspaceTokenGeneration: 0,
      githubOwnerId: "30",
      subject,
      maxTokens: 6000,
      maxAttempts: 2,
      subrequestLimit: 50,
      validUntilMs: future,
      releaseProofSha256: "e".repeat(64),
      delegationProofSha256: "f".repeat(64),
      controlTokenSha256: await sha256(controlToken),
      settingsKeySha256: await sha256(vault),
      receiptKeySha256: await sha256(receiptKey),
      githubDelegation: await seal(wrapper, delegationPurpose(identity, "github"), "ghs_synthetic_fixture"),
      workspaceDelegation: await seal(wrapper, delegationPurpose(identity, "workspace"), "narrow_workspace_fixture"),
      delegationScope: "installation-one-repo-actions-write-contents-read-checks-read",
      dbScope: "single-workspace",
      routes: connections.map((id, i) => ({
        id,
        approvalRevision: 5,
        connectionRevision: 2,
        credentialRevision: 1,
        connectionGeneration: 3,
        allowedClasses: classes,
        poolPolicy: "pool",
        dataPolicy: "data",
        budgetPolicy: "budget",
        poolLabel: "Fixture pool",
        upstreamLabel: "Fixture account",
        provider: i ? "deepseek" : "gemini",
        protocol: i ? "chat_completions" : "generate_content",
        model: i ? "deepseek-flash" : "gemini-helium",
        accountId: null,
        termsEvidenceSha256: "d".repeat(64),
      })),
    };
    const raw = JSON.stringify(evidence),
      pin = await sha256(raw);
    cs.prepare("INSERT INTO ai_hosted_installation_policy VALUES(?,'fixture','space',1,?)").run(pin, raw);
    cs.prepare("INSERT INTO ai_hosted_installation_activations(digest) VALUES(?)").run(pin);
    Object.assign(env, googleEnv, {
      APP_URL: origin,
      AI_HOSTED_CONTROL_TOKEN: controlToken,
      PROVIDER_CREDENTIALS_ENCRYPTION_KEY: vault,
      AI_HOSTED_RECEIPT_KEY_V1: receiptKey,
      AI_HOSTED_DELEGATION_KEY_V1: wrapper,
      AI_HOSTED_INSTALLATION_SHA256: pin,
    });
  }
  const publicKey = await crypto.subtle.exportKey("jwk", rsa.publicKey);
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.ok(useBootstrap, "unexpected outbound transport");
    if (url === "https://token.actions.githubusercontent.com/.well-known/jwks") {
      subrequests++;
      issuerFetches++;
      return response(url, { keys: [{ ...publicKey, kid: "fixture", alg: "RS256", use: "sig" }] });
    }
    if (url.startsWith(base)) return config.github(url, init);
    if (url === "https://oauth2.googleapis.com/token" || url.startsWith("https://www.googleapis.com/drive/v3/files/"))
      return googleFetch(url, init);
    if (url.startsWith("https://generativelanguage.googleapis.com/") || url.startsWith("https://api.deepseek.com/"))
      return config.provider(url, init);
    return assert.fail("unexpected host");
  });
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
    if (
      scenario === "retire-ack-loss" &&
      stmts.some((x) => x.sql.includes("DELETE FROM ai_hosted_workspace_slot WHERE singleton=1 AND cancelled=0"))
    ) {
      throw Error("fixture lost terminal slot DELETE acknowledgment");
    }
    if (applying && (scenario === "after-apply" || scenario === "full-bootstrap-after-apply")) {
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
    if (useBootstrap) {
      const before = subrequests;
      const result = await worker.fetch(req, env, {} as ExecutionContext);
      const cost = subrequests - before,
        path = new URL(req.url).pathname;
      measured.push({ path, cost });
      assert.ok(cost <= 50, `production fixture ${path} used ${cost} physical I/O calls with a 50-call limit`);
      return result;
    }
    try {
      const live = await hostedForEnvironment(env, async () => ({ ...config, currentSource: makeCurrent() }));
      return await handleApi(req, env, new URL(req.url), undefined, live);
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
  async function confirmCurrent(sourceId = row.file_id) {
    const preview = await ownerReq("/api/ai/preview", { source_id: sourceId, stage });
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
  async function start(sourceId = row.file_id) {
    const prev = dispatches;
    const consent = await confirmCurrent(sourceId);
    const started = await ownerReq("/api/runs/with-ai", { consent_id: consent });
    assert.equal(started.status, 201, await started.clone().text());
    const id = (await started.json()).run.id;
    const replay = await ownerReq("/api/runs/with-ai", { consent_id: consent });
    assert.equal((await replay.json()).run.id, id);
    assert.equal(dispatches, prev + 1);
    return id as string;
  }
  return {
    session,
    preset,
    connections,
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
    googleIO,
    measured,
    issuerFetches: () => issuerFetches,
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
      if (scenario === "normal" && !f.measured.length) {
        // Two package-level bootstrap DB calls + one cold pinned GitHub JWKS are outside handleApi in production.
        assert.ok(
          f.usage() - used + 3 <= 50,
          `golden HTTP request exceeded free Worker I/O headroom: ${f.usage() - used}+3`,
        );
      }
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
  assert.equal(
    (await rotated?.status(owner))?.runtime,
    "paused",
    "rotation also requires independently refreshed source authority",
  );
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
  test(`paused authenticated cancel retires only the slot and writer interlock: ${point}`, async (t) => {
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
    assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_workspace_slot").get()?.n, 0);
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

test("revoked uncertain send no longer blocks sync-only; original source remains excluded across revisions", async (t) => {
  const f = await setup(t, "unknown");
  const stale = await f.confirmCurrent(),
    id = await f.start();
  assert.equal((await runPeer(f, id, "unknown")).result, "held");
  assert.equal((await f.ownerReq("/api/runs/sync-only", {})).status, 409);
  const before = f.cs.prepare("SELECT used_attempts,reserved_tokens FROM ai_runtime_grants WHERE run_id=?").get(id);
  const cancelled = await f.ownerReq(`/api/runs/with-ai/${id}/cancel`, {});
  assert.equal(cancelled.status, 200, await cancelled.clone().text());
  assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_workspace_slot").get()?.n, 0);
  assert.equal(f.cs.prepare("SELECT status FROM ai_runtime_attempts").get()?.status, "uncertain");
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_work_holds").get()?.n, 1);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_source_holds").get()?.n, 1);
  assert.deepEqual(
    f.cs.prepare("SELECT used_attempts,reserved_tokens FROM ai_runtime_grants WHERE run_id=?").get(id),
    before,
  );
  assert.equal((await f.ownerReq("/api/runs/with-ai", { consent_id: stale })).status, 409);
  assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_workspace_slot").get()?.n, 0);
  const sync = await f.ownerReq("/api/runs/sync-only", {});
  assert.equal(sync.status, 202, await sync.clone().text());
  assert.equal(f.ws.sql.prepare("SELECT ai_mode FROM runs").get()?.ai_mode, "sources_only");
  assert.throws(() =>
    f.ws.sql.exec(
      "INSERT INTO runs(id,trigger,state,created_at,ai_mode) VALUES('legacy','manual','queued','now','legacy')",
    ),
  );
  const revised = "2026-12-10T13:30:00Z";
  f.cs.exec("UPDATE ai_preview_authority_heads SET generation=generation+1;");
  f.cs
    .prepare(
      "UPDATE ai_verified_transcripts SET head_generation=head_generation+1,drive_version='13',source_revision=? WHERE source_id=?",
    )
    .run(revised, row.file_id);
  f.ws.sql.prepare("UPDATE transcripts SET modified_time=? WHERE file_id=?").run(revised, row.file_id);
  assert.deepEqual((await (await f.ownerReq("/api/ai/transcripts")).json()).sources, []);
  assert.equal((await f.ownerReq("/api/ai/preview", { source_id: row.file_id, stage })).status, 404);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_dispatch_intents").get()?.n, 1);
  assert.equal(f.sends.length, 1);
  // The frozen uncertainty belongs to the original source, not every source in the workspace.
  // No capture or publish occurred in this fixture; mark synthetic source-only synchronization done.
  f.ws.sql.exec("UPDATE runs SET state='done' WHERE ai_mode='sources_only'");
  const unrelated = "independent-file";
  f.cs.prepare("INSERT INTO ai_preview_authority_heads VALUES('fixture','space',?,1,?)").run(unrelated, future);
  f.cs
    .prepare(`INSERT INTO ai_verified_transcripts SELECT owner_id,workspace_id,?,epoch,1,workspace_generation,
    source_revision,drive_version,folder_id,body_sha,title_sha,class_json,policy_stamp FROM ai_verified_transcripts WHERE source_id=?`)
    .run(unrelated, row.file_id);
  f.ws.sql
    .prepare(`INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,updated_at)
   SELECT ?,title,modified_time,raw_markdown,updated_at FROM transcripts WHERE file_id=?`)
    .run(unrelated, row.file_id);
  assert.notEqual(await f.start(unrelated), id);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_dispatch_intents").get()?.n, 2);
  assert.equal(f.sends.length, 1);
});
test("scope damage: never retire a cancelled uncertain slot missing its durable source hold", async (t) => {
  const f = await setup(t, "unknown"),
    id = await f.start();
  assert.equal((await runPeer(f, id, "unknown")).result, "held");
  f.cs.exec("DELETE FROM ai_runtime_source_holds");
  assert.equal((await f.ownerReq(`/api/runs/with-ai/${id}/cancel`, {})).status, 200);
  assert.equal(f.ws.sql.prepare("SELECT cancelled FROM ai_hosted_workspace_slot").get()?.cancelled, 1);
  assert.equal((await f.ownerReq("/api/runs/sync-only", {})).status, 409);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_work_holds").get()?.n, 1);
  assert.equal(f.sends.length, 1);
});

for (const mode of ["enabled", "paused", "retire-ack-loss"] as const) {
  test(`a proven successful hosted run never blocks later source refresh: ${mode}`, async (t) => {
    const f = await setup(t, mode === "retire-ack-loss" ? "retire-ack-loss" : "normal");
    const id = await f.start();
    assert.equal((await runPeer(f, id, "normal")).result, "complete");
    assert.equal(f.ws.sql.prepare("SELECT run_id FROM ai_hosted_workspace_slot").get()?.run_id, id);
    if (mode === "paused") {
      (f.env as Env & { AI_HOSTED_RUNTIME: string }).AI_HOSTED_RUNTIME = "paused";
      // Do not require a preceding owner read or any available signer after ordinary completion.
    } else {
      const r = await f.ownerReq("/api/runs/with-ai/current");
      assert.equal((await r.json()).run.state, "complete", "DELETE ACK loss must not replace durable completion");
      assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_workspace_slot").get()?.n, 0);
    }
    const sync = await f.ownerReq("/api/runs/sync-only", {});
    assert.equal(sync.status, 202, await sync.clone().text());
    assert.equal((await (await f.ownerReq(`/api/runs/with-ai/${id}`)).json()).run.state, "complete");
    assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_workspace_slot").get()?.n, 0);
    assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_transcript_receipts").get()?.n, 1);
    assert.equal(f.cs.prepare("SELECT state FROM ai_hosted_apply_permits").get()?.state, "proved");
    assert.equal(f.sends.length, 2);
  });
}
test("off owner read cannot retire unproved committed Workspace effect; trusted resumed owner read can", async (t) => {
  const f = await setup(t, "after-apply"),
    id = await f.start();
  assert.equal((await runPeer(f, id, "after-apply")).result, "held");
  const env = f.env as Env & { AI_HOSTED_RUNTIME: string };
  env.AI_HOSTED_RUNTIME = "paused";
  f.restore();
  assert.equal((await (await f.ownerReq("/api/runs/with-ai/current")).json()).run.state, "held");
  assert.equal((await f.ownerReq("/api/runs/sync-only", {})).status, 409);
  assert.equal(f.ws.sql.prepare("SELECT run_id FROM ai_hosted_workspace_slot").get()?.run_id, id);
  env.AI_HOSTED_RUNTIME = "enabled";
  assert.equal((await (await f.ownerReq("/api/runs/with-ai/current")).json()).run.state, "complete");
  env.AI_HOSTED_RUNTIME = "paused";
  assert.equal((await f.ownerReq("/api/runs/sync-only", {})).status, 202);
  assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_transcript_receipts").get()?.n, 1);
  assert.equal(f.sends.length, 2);
});
test("damaged hold keeps slot but does not prevent acknowledging the genuine cancelled writer fence", async (t) => {
  const f = await setup(t, "after-apply"),
    id = await f.start();
  assert.equal((await runPeer(f, id, "after-apply")).result, "held");
  (f.env as Env & { AI_HOSTED_RUNTIME: string }).AI_HOSTED_RUNTIME = "paused";
  f.cs.exec("DELETE FROM ai_runtime_source_holds");
  assert.equal((await f.ownerReq(`/api/runs/with-ai/${id}/cancel`, {})).status, 200);
  assert.equal(f.cs.prepare("SELECT state FROM ai_hosted_apply_permits").get()?.state, "barrier");
  assert.equal(f.ws.sql.prepare("SELECT cancelled FROM ai_hosted_workspace_slot").get()?.cancelled, 1);
  assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_transcript_receipts").get()?.n, 1);
  assert.equal((await f.ownerReq("/api/runs/sync-only", {})).status, 409);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_work_holds").get()?.n, 1);
  assert.equal(f.sends.length, 2);
});

for (const [mode, sends, checks] of [
  ["drive-deny-before", 0, 1],
  ["drive-revised-after-503", 1, 2],
  ["drive-deny-apply", 2, 3],
  ["drive-ticket-race", 0, 1],
] as const) {
  test(`fresh Google currentness precedes provider and protected apply: ${mode}`, async (t) => {
    const f = await setup(t, mode),
      id = await f.start();
    assert.deepEqual(f.googleIO, { token: 0, metadata: 0 }, "owner consent/status should not make a Google request");
    const res = await runPeer(f, id, mode);
    assert.notEqual(res.result, "complete");
    assert.equal(f.sends.length, sends);
    assert.deepEqual(f.googleIO, { token: 1, metadata: checks });
    const before = { ...f.googleIO };
    await f.ownerReq("/api/runs/with-ai/current");
    assert.deepEqual(f.googleIO, before, "owner reconciliation cannot refresh Google or resubmit");
    assert.equal(f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_transcript_effects").get()?.n, 0);
    assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_hosted_apply_permits").get()?.n, 0);
    if (mode === "drive-deny-apply")
      assert.equal(
        f.cs.prepare("SELECT status FROM ai_runtime_attempts WHERE status='accepted'").get()?.status,
        "accepted",
      );
  });
}

test("complete default Worker bootstrap including cold JWKS, fixed-origin Drive and Python stays within 50 I/O calls", async (t) => {
  const f = await setup(t, "full-bootstrap");
  // The rows and pin were created with the previous V1 envelope format before
  // upgrading the binding. The old name alone must not unlock reads or sends.
  const vault = f.env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY;
  assert.ok(vault);
  const snapshot = f.cs.prepare("SELECT * FROM ai_credentials ORDER BY connection_id");
  assert.deepEqual(
    snapshot.all().map((r) => r.key_version),
    [1, 1],
  );
  const digestBefore = await sha256(JSON.stringify(snapshot.all()));
  const pin = f.env.AI_HOSTED_INSTALLATION_SHA256;
  Object.assign(f.env, { AI_SETTINGS_KEY_V1: vault });
  delete f.env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY;
  const blocked = await f.ownerReq("/api/ai/preview", { source_id: row.file_id, stage });
  assert.equal(blocked.status, 409);
  assert.deepEqual(f.sends, []);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_dispatch_intents").get()?.n, 0);
  Reflect.deleteProperty(f.env, "AI_SETTINGS_KEY_V1");
  f.env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY = vault;
  const id = await f.start();
  const r = await runPeer(f, id, "normal");
  assert.equal(r.result, "complete");
  assert.equal(await sha256(JSON.stringify(snapshot.all())), digestBefore);
  assert.equal(f.env.AI_HOSTED_INSTALLATION_SHA256, pin);
  assert.deepEqual(f.sends, ["generativelanguage.googleapis.com", "api.deepseek.com"]);
  assert.deepEqual(f.googleIO, { token: 1, metadata: 3 });
  assert.ok(
    f.issuerFetches() >= 3,
    "prepare, claim, and execute must verify independently against cold keys in this fixture",
  );
  assert.ok(f.measured.some((x) => x.path.endsWith("/execute") && x.cost > 30));
  // New consent starts without an intervening owner read. Reclaim a proved
  // predecessor safely within the same deployment budget.
  const nextRevision = "2026-12-11T13:30:00Z";
  f.cs.exec("UPDATE ai_preview_authority_heads SET generation=generation+1");
  f.cs
    .prepare(
      "UPDATE ai_verified_transcripts SET head_generation=head_generation+1,drive_version='13',source_revision=? WHERE source_id=?",
    )
    .run(nextRevision, row.file_id);
  f.ws.sql.prepare("UPDATE transcripts SET modified_time=? WHERE file_id=?").run(nextRevision, row.file_id);
  const next = await f.start();
  assert.notEqual(next, id);
  assert.equal((await runPeer(f, next, "normal", await f.tokenFor(42))).result, "complete");
  t.diagnostic(JSON.stringify(f.measured));
});

test("default installed Worker keeps lost-ACK recovery and unrelated new dispatch in separate bounded requests", async (t) => {
  const f = await setup(t, "full-bootstrap-after-apply");
  const id = await f.start();
  assert.equal((await runPeer(f, id, "normal")).result, "held");
  assert.equal(
    f.ws.sql.prepare("SELECT count(*) n FROM ai_hosted_transcript_receipts").get()?.n,
    1,
    "Workspace commit survived",
  );
  assert.equal(f.cs.prepare("SELECT state FROM ai_hosted_apply_permits").get()?.state, "pending");
  f.restore();
  const unrelated = "alternate-file";
  f.cs.prepare("INSERT INTO ai_preview_authority_heads VALUES('fixture','space',?,1,?)").run(unrelated, future);
  f.cs
    .prepare(`INSERT INTO ai_verified_transcripts SELECT owner_id,workspace_id,?,epoch,1,workspace_generation,
  source_revision,drive_version,folder_id,body_sha,title_sha,class_json,policy_stamp FROM ai_verified_transcripts WHERE source_id=?`)
    .run(unrelated, row.file_id);
  f.ws.sql
    .prepare(`INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,updated_at)
  SELECT ?,title,modified_time,raw_markdown,updated_at FROM transcripts WHERE file_id=?`)
    .run(unrelated, row.file_id);
  const approved = await f.confirmCurrent(unrelated);
  const blocked = await f.ownerReq("/api/runs/with-ai", { consent_id: approved });
  assert.equal(blocked.status, 409, await blocked.clone().text());
  const refusal = await blocked.json();
  assert.equal(refusal.error, "hosted_predecessor_held");
  assert.match(refusal.message, /Check or cancel the previous hosted run/);
  assert.equal(
    f.cs.prepare("SELECT state FROM ai_hosted_apply_permits").get()?.state,
    "pending",
    "new start did not recover or apply",
  );
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_dispatch_intents").get()?.n, 1);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_work_holds").get()?.n, 1);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_source_holds").get()?.n, 1);
  assert.equal(
    f.cs.prepare("SELECT consumed_by_run FROM ai_consent_previews WHERE consent_id=?").get(approved)?.consumed_by_run,
    null,
  );
  const current = await f.ownerReq("/api/runs/with-ai/current");
  assert.equal((await current.json()).run.state, "complete");
  assert.equal(
    f.cs.prepare("SELECT count(*) n FROM ai_runtime_dispatch_intents").get()?.n,
    1,
    "owner GET reconciles without dispatch",
  );
  assert.equal(f.cs.prepare("SELECT state FROM ai_hosted_apply_permits").get()?.state, "proved");
  assert.equal(
    f.cs.prepare("SELECT count(*) n FROM ai_runtime_work_holds").get()?.n,
    0,
    "only independent signed evidence clears this hold",
  );
  const started = await f.ownerReq("/api/runs/with-ai", { consent_id: approved });
  assert.equal(started.status, 201, await started.clone().text());
  assert.notEqual((await started.json()).run.id, id);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_dispatch_intents").get()?.n, 2);
  assert.deepEqual(f.sends, ["generativelanguage.googleapis.com", "api.deepseek.com"], "no recovery request sends");
  assert.deepEqual(f.googleIO, { token: 1, metadata: 3 });
  t.diagnostic(JSON.stringify(f.measured));
});

test("same-consent concurrent delivery preserves exact pending recovery without a second dispatch", async (t) => {
  const f = await setup(t);
  const consent = await f.confirmCurrent();
  const parked = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const tx = f.ws.db.tx.bind(f.ws.db);
  f.ws.db.tx = async (stmts, guard, mode) => {
    const rows = await tx(stmts, guard, mode);
    if (stmts.some((x) => x.sql.includes("INSERT INTO ai_hosted_workspace_slot")) && rows[0]?.[0]?.nonce) {
      parked.resolve();
      await resume.promise;
    }
    return rows;
  };

  // Same coordinator used by both calls; pause the first at a real committed Workspace
  // reservation before its Control queue, while the duplicate goes through the owner HTTP route.
  const first = f.runtime.start(owner, f.ws.db, consent);
  let result: Awaited<typeof first>;
  try {
    await Promise.race([parked.promise, first.then(() => assert.fail("first start was supposed to park"))]);
    assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_hosted_intents").get()?.n, 0);
    const duplicate = await f.ownerReq("/api/runs/with-ai", { consent_id: consent });
    assert.equal(duplicate.status, 409, await duplicate.clone().text());
    assert.equal((await duplicate.json()).error, "hosted_run_held");
    const pending = await f.ownerReq(`/api/runs/with-ai/pending-start/by-consent/${consent}`);
    const slot = f.ws.sql.prepare("SELECT nonce,run_id FROM ai_hosted_workspace_slot").get();
    assert.equal(slot?.run_id, null);
    assert.equal((await pending.json()).pending_start_id, slot?.nonce);
    assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_dispatch_intents").get()?.n, 0);
  } finally {
    resume.resolve();
    result = await first;
  }
  assert.equal(result.created, true);
  assert.equal((await (await f.ownerReq(`/api/runs/with-ai/by-consent/${consent}`)).json()).run.id, result.run.id);
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_runtime_dispatch_intents").get()?.n, 1);
  assert.deepEqual(f.sends, [], "only the legitimate first runner dispatch is known; neither owner call sends");
});

test("malformed parked slot cannot make a typed predecessor claim", async (t) => {
  const f = await setup(t),
    consent = await f.confirmCurrent();
  f.ws.sql
    .prepare("INSERT INTO ai_hosted_workspace_slot(singleton,owner_id,workspace_id,consent_id,nonce) VALUES(1,?,?,?,?)")
    .run(owner.ownerId, owner.workspaceId, "unrecognized", crypto.randomUUID());
  const result = await f.ownerReq("/api/runs/with-ai", { consent_id: consent });
  assert.equal(result.status, 409);
  assert.equal((await result.json()).error, "hosted_run_held");
  assert.equal(f.cs.prepare("SELECT count(*) n FROM ai_hosted_intents").get()?.n, 0);
});

test("expired and paused installation repairs only a committed receipt after an unknown ACK, then advances safely", async (t) => {
  const f = await setup(t, "full-bootstrap-after-apply");
  const id = await f.start();
  assert.equal((await runPeer(f, id, "after-apply")).result, "held");
  assert.equal(f.cs.prepare("SELECT state FROM ai_hosted_apply_permits").get()?.state, "pending");
  assert.equal(f.ws.sql.prepare("SELECT COUNT(*) n FROM ai_hosted_transcript_receipts").get()?.n, 1);
  assert.equal(f.cs.prepare("SELECT COUNT(*) n FROM ai_runtime_work_holds").get()?.n, 1);
  const orig = f.cs.prepare("SELECT evidence_json FROM ai_hosted_installation_policy").get()?.evidence_json;
  assert.equal(typeof orig, "string");
  assert.ok(orig);
  const old = JSON.parse(String(orig));
  const sends = f.sends.length,
    jwks = f.issuerFetches(),
    google = { ...f.googleIO };
  f.env.AI_HOSTED_RUNTIME = "disabled";
  f.env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY = "unavailable";
  t.mock.method(Date, "now", () => future + 1);
  await assert.rejects(() => operatorRecoverHostedReceipt(f.env, crypto.randomUUID()));
  await assert.rejects(() => operatorRecoverHostedReceipt(f.env, id)); // Genuine receipt read outage retains every hold.
  assert.equal(f.cs.prepare("SELECT COUNT(*) n FROM ai_runtime_work_holds").get()?.n, 1);
  f.restore();
  const before = f.ws.sql.prepare("SELECT mac FROM ai_hosted_transcript_receipts").get()?.mac;
  assert.equal(typeof before, "string");
  assert.ok(before);
  f.ws.sql.exec(
    "UPDATE ai_hosted_transcript_receipts SET mac=CASE WHEN substr(mac,1,1)='A' THEN 'B' ELSE 'A' END||substr(mac,2)",
  );
  await assert.rejects(() => operatorRecoverHostedReceipt(f.env, id));
  assert.equal(f.cs.prepare("SELECT COUNT(*) n FROM ai_runtime_work_holds").get()?.n, 1);
  f.ws.sql.prepare("UPDATE ai_hosted_transcript_receipts SET mac=?").run(before);
  assert.deepEqual(await operatorRecoverHostedReceipt(f.env, id), {
    state: "verified_receipt_reconciled_runtime_still_paused",
    generation: 1,
  });
  await operatorRecoverHostedReceipt(f.env, id); // Idempotent after a lost recovery ACK.
  assert.equal(f.cs.prepare("SELECT state FROM ai_hosted_apply_permits").get()?.state, "proved");
  assert.equal(f.cs.prepare("SELECT state FROM ai_hosted_intents").get()?.state, "done");
  assert.equal(f.cs.prepare("SELECT COUNT(*) n FROM ai_runtime_work_holds").get()?.n, 0);
  assert.equal(f.cs.prepare("SELECT COUNT(*) n FROM ai_runtime_source_holds").get()?.n, 0);
  assert.equal(f.ws.sql.prepare("SELECT COUNT(*) n FROM ai_hosted_workspace_slot").get()?.n, 0);
  assert.equal(f.ws.sql.prepare("SELECT COUNT(*) n FROM ai_hosted_transcript_receipts").get()?.n, 1);
  assert.equal(f.sends.length, sends);
  assert.equal(f.issuerFetches(), jwks);
  assert.deepEqual(f.googleIO, google);
  const fresh = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const wrapper = f.env.AI_HOSTED_DELEGATION_KEY_V1;
  assert.ok(wrapper);
  const next = { ...old, generation: 2, validUntilMs: future + 600000, settingsKeySha256: await sha256(fresh) };
  next.githubDelegation = await seal(wrapper, delegationPurpose(next, "github"), "ghs_new_fixture");
  next.workspaceDelegation = await seal(wrapper, delegationPurpose(next, "workspace"), "narrow_workspace_fixture");
  const raw = JSON.stringify(next),
    pin = await sha256(raw);
  f.cs
    .prepare("UPDATE ai_hosted_installations SET generation=2, valid_until_ms=? WHERE workspace_id='space'")
    .run(next.validUntilMs);
  f.cs.prepare("INSERT INTO ai_hosted_installation_policy VALUES(?,'fixture','space',2,?)").run(pin, raw);
  const oldPin = f.env.AI_HOSTED_INSTALLATION_SHA256;
  f.env.AI_HOSTED_INSTALLATION_SHA256 = pin;
  f.env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY = fresh;
  await assert.rejects(() => operatorRecoverHostedReceipt(f.env, id));
  assert.deepEqual(await operatorInstallation(f.env, "apply"), {
    state: "enrolled_runtime_still_paused",
    generation: 2,
  });
  await assert.rejects(() => operatorRecoverHostedReceipt(f.env, id)); // A current activation cannot recover another generation.
  f.env.AI_HOSTED_INSTALLATION_SHA256 = oldPin;
  f.env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY = undefined;
  assert.equal((await operatorRecoverHostedReceipt(f.env, id)).generation, 1);
});

test("mobile transcript preset through signed runner", { skip: !process.env.WB_TRANSCRIPT_BROWSER }, async (t) => {
  const f = await setup(t, "full-bootstrap");
  // Start in the opposite order. Only the browser's persisted edit can select the 503-first sequence.
  f.cs.prepare("DELETE FROM ai_preset_routes WHERE user_id='fixture' AND preset_id=?").run(f.preset);
  for (const [i, id] of [...f.connections].reverse().entries())
    f.cs.prepare("INSERT INTO ai_preset_routes VALUES('fixture',?,?,?)").run(f.preset, i, id);
  const browser = spawn("python3", ["scripts/smoke/transcript-browser.py"], {
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 120000,
  });
  const exit = new Promise<number | null>((resolve, reject) => {
    browser.once("error", reject);
    browser.once("exit", resolve);
  });
  let started = "",
    consumed = false;
  const replyToBrowser = (value: unknown) => browser.stdin.write(`${JSON.stringify(value)}\n`);
  const lines = createInterface({ input: browser.stdout });
  replyToBrowser({ session: f.session, origin });
  try {
    for await (const line of lines) {
      const m = JSON.parse(line);
      if (m.changed === true) {
        assert.ok(consumed);
        f.ws.sql.exec("UPDATE transcripts SET raw_markdown=replace(raw_markdown,'amber','green')");
        replyToBrowser({ changed: true });
        continue;
      }
      if (m.job === true) {
        assert.ok(started && !consumed);
        assert.deepEqual(f.sends, []);
        const result = await runPeer(f, started, "full-bootstrap");
        assert.deepEqual(f.sends, ["generativelanguage.googleapis.com", "api.deepseek.com"]);
        consumed = true;
        replyToBrowser({ result: result.result });
        continue;
      }
      const url = new URL(m.url);
      assert.ok(url.origin === origin && url.pathname.startsWith("/api/") && !url.pathname.startsWith("/api/job/"));
      const res = await f.api(
        new Request(url, {
          method: m.method,
          headers: m.headers,
          ...(m.body ? { body: m.body } : {}),
        }),
      );
      const body = await res.text();
      if (url.pathname === "/api/runs/with-ai" && m.method === "POST") {
        assert.equal(res.status, 201, body);
        started = JSON.parse(body).run.id;
      }
      replyToBrowser({ status: res.status, body });
    }
    assert.equal(await exit, 0);
    assert.ok(consumed);
    assert.equal(f.ws.sql.prepare("SELECT count(*) AS n FROM ai_hosted_transcript_effects").get()?.n, 1);
  } finally {
    lines.close();
    browser.kill();
  }
});

test("owner sees only the proved completed transcript result; reading is local, private and never mutates", async (t) => {
  const otherWs = workspace();
  t.after(() => otherWs.sql.close());
  otherWs.sql.exec("INSERT INTO ai_hosted_workspace_enrollment VALUES(1,'other','other-space')");
  const f = await setup(t, "full-bootstrap", otherWs.db);
  const id = await f.start();
  const exact = `/api/runs/with-ai/${id}/result`;
  const latest = "/api/runs/with-ai/latest-completed/result";
  const generic = async (res: Response, status = 404) => {
    assert.equal(res.status, status);
    assert.doesNotMatch(await res.text(), /Fixture meeting|Bring samples|Noa:|Design sync/);
  };
  await generic(await f.ownerReq(exact));
  assert.equal((await runPeer(f, id, "full-bootstrap")).result, "complete");
  const changes = () => [f.ws.sql, f.cs].map((db) => db.prepare("select total_changes() as n").get()?.n);
  const before = changes(),
    google = { ...f.googleIO },
    sends = [...f.sends];
  for (const url of [exact, latest]) {
    const res = await f.ownerReq(url);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    assert.deepEqual(await res.json(), {
      run_id: id,
      source_title: row.title,
      source_revision: row.modified_time,
      summary: "Fixture meeting",
      decisions: ["Use the amber option"],
      my_action_items: [{ task: "Bring samples", owner: "Noa", quote: "Noa: I'll bring samples." }],
      waiting_on_others: [],
      open_questions: [],
    });
  }
  assert.deepEqual(changes(), before, "reading the result must not even retire a completed slot");
  assert.equal(
    f.ws.sql.prepare("SELECT extracted_yaml FROM transcripts WHERE file_id=?").get(row.file_id)?.extracted_yaml,
    null,
  );
  await generic(await f.api(new Request(origin + exact)), 401);
  await generic(
    await f.api(
      new Request(origin + exact, {
        headers: { Cookie: `wb_session=${f.session}`, Authorization: "Bearer synthetic" },
      }),
    ),
    403,
  );
  f.cs.exec(
    "INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('other','other@example.invalid','other-space','https://other-ws.turso.io','today')",
  );
  const other = crypto.randomUUID();
  f.cs
    .prepare("INSERT INTO sessions(hash,user_id,created_at,expires_at) VALUES(?,'other','today','9999-01-01')")
    .run(await sha256(other));
  for (const url of [exact, latest])
    await generic(await f.api(new Request(origin + url, { headers: { Cookie: `wb_session=${other}` } })));
  // Each isolated fixture mutation invalidates exactly one piece of the proof. No resubmission or stale display.
  const denied = async (db: typeof f.cs, sql: string) => {
    db.exec("SAVEPOINT probe");
    try {
      db.exec(sql);
      await generic(await f.ownerReq(exact));
      await generic(await f.ownerReq(latest));
    } finally {
      db.exec("ROLLBACK TO probe;RELEASE probe");
    }
  };
  await denied(f.ws.sql, "UPDATE transcripts SET raw_markdown=replace(raw_markdown,'amber','green')");
  await denied(f.ws.sql, "UPDATE settings SET version=version+1 WHERE id=1");
  await denied(f.ws.sql, "UPDATE transcripts SET title='Other meeting'");
  await denied(f.ws.sql, "DELETE FROM ai_hosted_transcript_receipts;DELETE FROM ai_hosted_transcript_effects");
  await denied(f.ws.sql, "UPDATE ai_hosted_transcript_effects SET normalized_yaml='{}'");
  await denied(f.cs, "UPDATE ai_hosted_apply_permits SET state='barrier'");
  await denied(f.cs, "UPDATE ai_preview_authority_heads SET generation=generation+1");
  const mode = f.env.AI_HOSTED_RUNTIME;
  try {
    f.env.AI_HOSTED_RUNTIME = "disabled";
    await generic(await f.ownerReq(exact));
  } finally {
    f.env.AI_HOSTED_RUNTIME = mode;
  }
  assert.deepEqual(f.sends, sends);
  assert.deepEqual(f.googleIO, google);
});
