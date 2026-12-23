import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  delegationPurpose,
  operatorInstallation,
  readHostedInstallation,
  readHostedInstallationIdentity,
} from "../src/ai_hosted_installation.ts";
import { b64url, seal, sha256 } from "../src/crypto.ts";
import { Db, type Stmt } from "../src/db.ts";
import worker from "../src/index.ts";
import { migrations } from "../src/migrations.gen.ts";
import { workspace } from "./money_fixture.ts";

const origin = "https://work-briefing.ahsan-khan.workers.dev",
  wsUrl = "https://fixture-owner.turso.io",
  ctrlUrl = "https://fixture-control.turso.io";
const rand = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
async function fx(t: TestContext, mutate?: (e: Record<string, unknown>) => void, alias?: string, stage = true) {
  const c = workspace(),
    ws = workspace(),
    future = Date.now() + 600000;
  t.after(() => {
    c.sql.close();
    ws.sql.close();
  });
  for (const m of migrations.control) for (const s of m.statements) c.sql.exec(s);
  for (const [f, kind] of [
    [c, "control"],
    [ws, "workspace"],
  ] as const) {
    f.sql.exec(
      "PRAGMA foreign_keys=ON; CREATE TABLE _migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL)",
    );
    for (const m of migrations[kind])
      f.sql.prepare("INSERT INTO _migrations VALUES(?,?,'fixture')").run(m.version, m.name);
  }
  const release = {
    repo: "fixture/hosted",
    repositoryId: "72",
    releaseId: "51",
    tag: "approved",
    commitSha: "e".repeat(40),
    releaseDigest: `sha256:${"d".repeat(64)}`,
  };
  const env = {
    APP_URL: origin,
    CONTROL_DB_URL: ctrlUrl,
    TURSO_GROUP_TOKEN: "fixture_legacy_group",
    TURSO_PLATFORM_TOKEN: "fixture_legacy_platform",
    APP_KEY: rand(),
    AI_HOSTED_RUNTIME: "disabled",
    AI_HOSTED_CONTROL_TOKEN: "fixture_narrow_control",
    AI_HOSTED_RECEIPT_KEY_V1: rand(),
    PROVIDER_CREDENTIALS_ENCRYPTION_KEY: rand(),
    AI_HOSTED_DELEGATION_KEY_V1: rand(),
    AI_HOSTED_INSTALLATION_SHA256: "",
  } as Env & {
    AI_HOSTED_CONTROL_TOKEN: string;
    PROVIDER_CREDENTIALS_ENCRYPTION_KEY: string;
    AI_HOSTED_RECEIPT_KEY_V1: string;
    AI_HOSTED_DELEGATION_KEY_V1: string;
  };
  const id = { ownerId: "owner", workspaceId: "solo", dbUrl: wsUrl, generation: 2, release };
  const e = {
    v: 1,
    ...id,
    authorizationGeneration: 4,
    workspaceTokenGeneration: 0,
    controlUrl: ctrlUrl,
    origin,
    githubOwnerId: "71",
    subject: "repo:fixture@71/hosted@72:ref:refs/tags/approved",
    maxTokens: 800,
    maxAttempts: 2,
    subrequestLimit: 50,
    validUntilMs: future,
    releaseProofSha256: "a".repeat(64),
    delegationProofSha256: "b".repeat(64),
    controlTokenSha256: await sha256(env.AI_HOSTED_CONTROL_TOKEN),
    settingsKeySha256: await sha256(env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY),
    receiptKeySha256: await sha256(env.AI_HOSTED_RECEIPT_KEY_V1),
    githubDelegation: await seal(
      env.AI_HOSTED_DELEGATION_KEY_V1,
      delegationPurpose(id, "github"),
      "ghs_fixture_narrow",
    ),
    workspaceDelegation: await seal(
      env.AI_HOSTED_DELEGATION_KEY_V1,
      delegationPurpose(id, "workspace"),
      "fixture_scoped_workspace",
    ),
    delegationScope: "installation-one-repo-actions-write-contents-read-checks-read",
    dbScope: "single-workspace",
    routes: [
      {
        id: "route",
        approvalRevision: 3,
        connectionRevision: 1,
        credentialRevision: 1,
        connectionGeneration: 1,
        allowedClasses: ["transcripts"],
        provider: "deepseek",
        protocol: "chat_completions",
        model: "deepseek-flash",
        accountId: null,
        poolPolicy: "pool",
        dataPolicy: "data",
        budgetPolicy: "budget",
        poolLabel: "Fixture pool",
        upstreamLabel: "Fixture account",
        termsEvidenceSha256: "c".repeat(64),
      },
    ],
  };
  mutate?.(e);
  const raw = JSON.stringify(e),
    pin = await sha256(raw);
  env.AI_HOSTED_INSTALLATION_SHA256 = pin;
  c.sql
    .prepare(
      "INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('owner','owner@fixture.invalid','space',?,'now')",
    )
    .run(wsUrl);
  c.sql.exec(
    "INSERT INTO ai_runtime_workspaces VALUES('solo','owner',1,4);INSERT INTO ai_connections VALUES('owner','route','Backup','deepseek','chat_completions','deepseek-flash',NULL,1,0,1,1,1); INSERT INTO ai_credentials VALUES('owner','route',1,1,'fixture');INSERT INTO ai_runtime_approvals VALUES('owner','route','pool','data','budget',3,1,1,1,1,'known_nonbillable','[\"transcripts\"]');",
  );
  c.sql.prepare("INSERT INTO ai_hosted_route_bounds VALUES('owner','route',3,?,1,40960,100,2000,8000)").run(future);
  c.sql
    .prepare("INSERT INTO ai_hosted_installations VALUES('solo',2,?,?,?,?,?,?,?,2,800,?)")
    .run(
      release.repo,
      release.repositoryId,
      release.releaseId,
      release.tag,
      release.commitSha,
      release.releaseDigest,
      `${origin}/ai/runner`,
      future,
    );
  if (alias)
    c.sql
      .prepare(
        "INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('owner2','owner2@fixture.invalid','space2',?,'now')",
      )
      .run(alias);
  if (stage) c.sql.prepare("INSERT INTO ai_hosted_installation_policy VALUES(?,'owner','solo',2,?)").run(pin, raw);
  const calls: string[] = [];
  const ports = {
    db: (url: string, cap: string) => {
      calls.push(url);
      if (url === ctrlUrl && cap === env.AI_HOSTED_CONTROL_TOKEN) return c.db;
      if (url === wsUrl && cap === "fixture_scoped_workspace") return ws.db;
      return assert.fail("wrong database capability");
    },
    fetcher: (async () => assert.fail("unexpected external request")) as typeof fetch,
  };
  return { c, ws, e, env, ports, calls, pin };
}

test("offline hosted preparation accepts only the new binding and preserves the existing evidence key digest", async (t) => {
  const f = await fx(t);
  const dir = mkdtempSync(join(tmpdir(), "wb-hosted-prepare-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const input = join(dir, "proof.json"),
    output = join(dir, "sealed.json");
  const draft: Record<string, unknown> = { ...f.e };
  for (const field of [
    "githubDelegation",
    "workspaceDelegation",
    "controlTokenSha256",
    "settingsKeySha256",
    "receiptKeySha256",
  ])
    delete draft[field];
  writeFileSync(input, JSON.stringify(draft), { mode: 0o600 });
  const vault = f.env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY;
  const prepare = (binding: string) =>
    spawnSync(process.execPath, ["scripts/hosted-installation.mjs", "prepare", input, output], {
      env: {
        AI_HOSTED_CONTROL_TOKEN: f.env.AI_HOSTED_CONTROL_TOKEN,
        AI_HOSTED_DELEGATION_KEY_V1: f.env.AI_HOSTED_DELEGATION_KEY_V1,
        AI_HOSTED_RECEIPT_KEY_V1: f.env.AI_HOSTED_RECEIPT_KEY_V1,
        AI_HOSTED_PREPARE_GITHUB_TOKEN: "ghs_fixture_narrow",
        AI_HOSTED_PREPARE_WORKSPACE_TOKEN: "fixture_scoped_workspace",
        [binding]: vault,
      },
      encoding: "utf8",
      timeout: 10000,
    });
  const oldBinding = prepare("AI_SETTINGS_KEY_V1");
  assert.equal(oldBinding.status, 1);
  assert.ok(!existsSync(output));
  const newBinding = prepare("PROVIDER_CREDENTIALS_ENCRYPTION_KEY");
  assert.equal(newBinding.status, 0);
  const raw = readFileSync(output, "utf8");
  assert.equal(JSON.parse(JSON.parse(raw).evidence_json).settingsKeySha256, f.e.settingsKeySha256);
  assert.ok(
    ![raw, oldBinding.stdout, oldBinding.stderr, newBinding.stdout, newBinding.stderr].some((s) => s.includes(vault)),
  );
});

test("no public runtime opt-in, broader token or unactivated Control receipt can open enrollment", async (t) => {
  const f = await fx(t);
  assert.equal(await readHostedInstallation(f.env, f.ports), null);
  assert.deepEqual(f.calls, []);
  f.env.AI_HOSTED_RUNTIME = "enabled";
  assert.equal(await readHostedInstallation(f.env, f.ports), null);
  assert.deepEqual(f.calls, [ctrlUrl]);
  await assert.rejects(() => operatorInstallation(f.env, "apply", f.ports));
  f.env.AI_HOSTED_RUNTIME = "disabled";
  assert.deepEqual(await operatorInstallation(f.env, "validate", f.ports), { state: "validated", generation: 2 });
  assert.equal(await f.ws.db.one("SELECT 1 FROM ai_hosted_workspace_enrollment"), undefined);
  assert.equal(await f.c.db.one("SELECT 1 FROM ai_hosted_installation_activations"), undefined);
  assert.deepEqual(await operatorInstallation(f.env, "apply", f.ports), {
    state: "enrolled_runtime_still_paused",
    generation: 2,
  });
  assert.equal(await readHostedInstallation(f.env, f.ports), null);
  f.env.AI_HOSTED_RUNTIME = "enabled";
  f.calls.length = 0;
  const installed = await readHostedInstallation(f.env, f.ports);
  assert.ok(installed);
  assert.deepEqual(f.calls, [ctrlUrl, wsUrl]);
  assert.equal(await installed.workspace({ ownerId: "other", workspaceId: "solo" }), null);
  assert.equal(await installed.githubToken(installed.principal, { ...f.e.release, tag: "other" }), null);
  assert.equal(await installed.githubToken(installed.principal, f.e.release), "ghs_fixture_narrow");
  assert.equal(await installed.terms(installed.principal, "route", 2), null);
  assert.deepEqual(await installed.terms(installed.principal, "route", 3), {
    poolLabel: "Fixture pool",
    upstreamLabel: "Fixture account",
  });
  assert.equal(installed.credentialKey(3), null);
  assert.equal(await installed.signingKey(2), null);
  assert.equal((await installed.signingKey(1))?.extractable, false);
  const pin = f.env.AI_HOSTED_INSTALLATION_SHA256;
  f.env.AI_HOSTED_INSTALLATION_SHA256 = "0".repeat(64);
  assert.equal(await readHostedInstallation(f.env, f.ports), null);
  f.env.AI_HOSTED_INSTALLATION_SHA256 = pin;
  f.env.AI_HOSTED_RECEIPT_KEY_V1 = f.env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY;
  assert.equal(await readHostedInstallation(f.env, f.ports), null);
});
for (const [description, edit] of [
  [
    "subject owner overlap",
    (e: Record<string, unknown>) => {
      e.subject = "repo:fixture@77/hosted@72:ref:refs/tags/approved";
    },
  ],
  [
    "swapped credential envelopes",
    (e: Record<string, unknown>) => {
      [e.githubDelegation, e.workspaceDelegation] = [e.workspaceDelegation, e.githubDelegation];
    },
  ],
  [
    "unproved delegation",
    (e: Record<string, unknown>) => {
      delete e.delegationProofSha256;
    },
  ],
  [
    "missing account terms",
    (e: Record<string, unknown>) => {
      const first = (e.routes as { termsEvidenceSha256: string }[])[0];
      if (first) first.termsEvidenceSha256 = "";
    },
  ],
  [
    "no paid tier upgrade",
    (e: Record<string, unknown>) => {
      e.subrequestLimit = 1000;
    },
  ],
  [
    "unconfirmed free tier headroom",
    (e: Record<string, unknown>) => {
      e.maxAttempts = 3;
    },
  ],
] as const)
  test(description, async (t) => {
    const { env, ports } = await fx(t, edit);
    await assert.rejects(() => operatorInstallation(env, "validate", ports));
  });
test("stale or ambiguous authority never activates and activation cannot erase held work", async (t) => {
  const f = await fx(t);
  const check = () => operatorInstallation(f.env, "apply", f.ports);
  f.ws.sql.exec("UPDATE _migrations SET name='other' WHERE version=18");
  await assert.rejects(check);
  f.ws.sql.exec("UPDATE _migrations SET name='0018_ai_hosted_claims.sql' WHERE version=18");
  f.ws.sql.exec("INSERT INTO runs(id,trigger,state,created_at) VALUES('old','manual','running','now')");
  await assert.rejects(check);
  f.ws.sql.exec("UPDATE runs SET state='done' WHERE id='old'");
  f.c.sql.exec("UPDATE ai_runtime_approvals SET billing='unknown'");
  await assert.rejects(check);
  f.c.sql.exec("UPDATE ai_runtime_approvals SET billing='known_nonbillable',pool_policy_id='new-terms'");
  await assert.rejects(check);
  f.c.sql.exec(
    "UPDATE ai_runtime_approvals SET pool_policy_id='pool';INSERT INTO ai_runtime_workspaces VALUES('also','owner',1,1)",
  );
  await assert.rejects(check);
  f.c.sql.exec("DELETE FROM ai_runtime_workspaces WHERE workspace_id='also'");
  const tx = f.c.db.tx.bind(f.c.db);
  f.c.db.tx = async () => {
    throw Error("fixture control outage");
  };
  await assert.rejects(check);
  assert.deepEqual((await f.ws.db.one("SELECT owner_id FROM ai_hosted_workspace_enrollment"))?.owner_id, "owner");
  assert.equal(await f.c.db.one("SELECT 1 FROM ai_hosted_installation_activations"), undefined);
  f.c.db.tx = tx;
  await check();
  await check();
  assert.equal((await f.c.db.one("SELECT COUNT(*) AS n FROM ai_hosted_installation_activations"))?.n, 1);
  assert.throws(() => f.c.sql.exec("UPDATE ai_hosted_installations SET tag='changed'"));
  assert.throws(() => f.c.sql.exec("UPDATE ai_runtime_workspaces SET enabled=0"));
  f.c.sql.exec("UPDATE ai_runtime_workspaces SET enabled=0,authorization_generation=5");
  f.env.AI_HOSTED_RUNTIME = "enabled";
  assert.equal(await readHostedInstallation(f.env, f.ports), null);
});
test("real Worker entry uses deployment evidence, the scoped databases, fixed issuer, distinct keys, and never contacts a provider", async (t) => {
  const f = await fx(t);
  await operatorInstallation(f.env, "apply", f.ports);
  f.env.AI_HOSTED_RUNTIME = "enabled";
  const calls: string[] = [];
  function target(self: Db) {
    const d = self as unknown as { endpoint: string; token: string };
    if (
      d.endpoint === `${ctrlUrl}/v2/pipeline` &&
      [f.env.AI_HOSTED_CONTROL_TOKEN, f.env.TURSO_GROUP_TOKEN].includes(d.token)
    ) {
      calls.push(d.token === f.env.AI_HOSTED_CONTROL_TOKEN ? "scoped-control" : "session-control");
      return f.c.db;
    }
    if (
      d.endpoint === `${wsUrl}/v2/pipeline` &&
      [f.env.TURSO_GROUP_TOKEN, "fixture_scoped_workspace"].includes(d.token)
    ) {
      calls.push(d.token === f.env.TURSO_GROUP_TOKEN ? "session-workspace" : "scoped-workspace");
      return f.ws.db;
    }
    return assert.fail("unexpected DB destination");
  }
  t.mock.method(Db.prototype, "many", function (this: Db, s: readonly Stmt[]) {
    return target(this).many(s);
  });
  t.mock.method(Db.prototype, "tx", function (this: Db, s: readonly Stmt[], g?: Stmt, mode?: "read" | "write") {
    return target(this).tx(s, g, mode);
  });
  const rsa = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", rsa.publicKey);
  const jwks = "https://token.actions.githubusercontent.com/.well-known/jwks";
  t.mock.method(globalThis, "fetch", async (u: string, o: RequestInit) => {
    assert.equal(u, jwks);
    assert.equal(o.redirect, "error");
    assert.equal(o.cache, "no-store");
    calls.push("issuer");
    const res = Response.json({ keys: [{ ...jwk, kid: "fixture" }] }, { headers: { "cache-control": "no-store" } });
    Object.defineProperty(res, "url", { value: u });
    return res;
  });
  f.c.sql.prepare("INSERT INTO sessions VALUES(?,'owner','today','9999-01-01')").run(await sha256("fixture-session"));
  const h = "a".repeat(64);
  f.c.sql.prepare("INSERT INTO ai_preview_authority_heads VALUES('owner','solo','source',1,?)").run(f.e.validUntilMs);
  f.c.sql.prepare("INSERT INTO ai_transcript_owner_heads VALUES('solo','owner',1,4,1,?,?)").run(h, h);
  f.c.sql
    .prepare(
      "INSERT INTO ai_verified_transcripts VALUES('owner','solo','source',1,1,4,'rev','1','folder',?,?,'[\"transcripts\"]','fixture')",
    )
    .run(h, h);
  const get = () =>
    worker.fetch(
      new Request(`${origin}/api/ai/runner/status`, { headers: { Cookie: "wb_session=fixture-session" } }),
      f.env,
      {} as ExecutionContext,
    );
  const res = await get();
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.equal(body.runtime, "ready", JSON.stringify(body));
  assert.equal(body.repository, f.e.release.repo);
  assert.ok(
    calls.includes("scoped-control") && calls.includes("scoped-workspace") && calls.includes("issuer"),
    String(calls),
  );
  t.diagnostic(
    `Cold installed Worker owner status: ${calls.length} total external-equivalent calls including fixed issuer`,
  );
  assert.ok(calls.length <= 50, `cold start/status: ${calls.length}`);
  calls.length = 0;
  f.c.sql.exec("UPDATE ai_runtime_approvals SET billing='paid'");
  const paused = await get();
  assert.equal((await paused.json()).runtime, "paused");
  assert.ok(calls.every((x) => x !== "provider"));
  assert.ok(!JSON.stringify(body).includes("ghs_"));
});

test("source publication identity does not need execution secrets or network issuer", async (t) => {
  const f = await fx(t);
  await operatorInstallation(f.env, "apply", f.ports);
  f.env.AI_HOSTED_RUNTIME = "enabled";
  f.env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY = "unavailable";
  f.env.AI_HOSTED_RECEIPT_KEY_V1 = "unavailable";
  f.calls.length = 0;
  const id = await readHostedInstallationIdentity(f.env, f.ports);
  assert.equal(id?.ownerId, "owner");
  assert.equal(id?.workspaceId, "solo");
  assert.equal(id?.controlDb, f.c.db);
  assert.equal(id?.workspaceDb, f.ws.db);
  assert.deepEqual(f.calls, [ctrlUrl, wsUrl]);
  assert.equal(await readHostedInstallation(f.env, f.ports), null);
});

test("database statements refuse redirection away from scoped installation endpoints", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls++;
    assert.equal(url, `${ctrlUrl}/v2/pipeline`);
    assert.equal(init.redirect, "error");
    return new Response(null, { status: 307, headers: { Location: "https://fixture.invalid/not-a-database" } });
  });
  await assert.rejects(() => new Db(ctrlUrl, "only-a-fixture").one("SELECT 1"));
  assert.equal(calls, 1);
});

test("same approval revision does not attest replaced credentials, role or disclosure terms", async (t) => {
  const f = await fx(t);
  const validate = () => operatorInstallation(f.env, "validate", f.ports);
  await validate();
  f.c.sql.exec("UPDATE ai_runtime_approvals SET allowed_classes_json=json_array('transcripts','mail')");
  await assert.rejects(validate);
  f.c.sql.exec(
    "UPDATE ai_runtime_approvals SET allowed_classes_json=json_array('transcripts'); UPDATE ai_connections SET credential_revision=2; UPDATE ai_credentials SET credential_revision=2",
  );
  await assert.rejects(validate);
  // Reprovisioning a current approval without advancing its approval revision cannot bless a different key.
  f.c.sql.exec("UPDATE ai_runtime_approvals SET credential_revision=2");
  await assert.rejects(validate);
});
test("directory uniqueness covers URL aliases without blocking canonical non-enrolled tenants", async (t) => {
  for (const opt of [
    " https://fixture-owner.turso.io ",
    "https://fixture-owner.turso.io:443",
    "libsql://fixture-owner.turso.io",
  ]) {
    const f = await fx(t, undefined, opt);
    await assert.rejects(() => operatorInstallation(f.env, "validate", f.ports));
  }
  const f = await fx(t);
  const add = f.c.sql.prepare(
    "INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('owner2','owner2@fixture.invalid','space2',?,'now')",
  );
  add.run("libsql://fixture-other.turso.io");
  await operatorInstallation(f.env, "apply", f.ports);
  assert.throws(() =>
    f.c.sql.prepare("UPDATE users SET db_url=? WHERE id='owner'").run("https://other-owner.turso.io"),
  );
  assert.throws(() =>
    f.c.sql.prepare("UPDATE users SET db_url=? WHERE id='owner2'").run("https://fixture-owner.turso.io:443"),
  );
  assert.throws(() => f.c.sql.exec("UPDATE OR REPLACE users SET id='owner' WHERE id='owner2'"));
  assert.throws(() =>
    f.c.sql.prepare("UPDATE OR REPLACE users SET email='owner@fixture.invalid' WHERE id='owner2'").run(),
  );
});

async function keysFixture(t: TestContext, { env, c }: Awaited<ReturnType<typeof fx>>, platform: typeof fetch) {
  env.TURSO_ORG = "fixture-org";
  c.sql
    .prepare("INSERT INTO sessions VALUES(?,'owner','today','9999-01-01')")
    .run(await sha256("keys-fixture-session"));
  t.mock.method(Db.prototype, "many", function (this: Db, s: readonly Stmt[]) {
    const d = this as unknown as { endpoint: string; token: string };
    assert.equal(d.endpoint, `${ctrlUrl}/v2/pipeline`);
    assert.equal(d.token, env.TURSO_GROUP_TOKEN);
    return c.db.many(s);
  });
  t.mock.method(globalThis, "fetch", platform);
  return (revoke: boolean) =>
    worker.fetch(
      new Request(`${origin}/api/keys/database`, {
        method: "POST",
        headers: {
          Cookie: "wb_session=keys-fixture-session",
          "X-Requested-With": "briefing",
          "Content-Type": "application/json",
          Origin: origin,
        },
        body: JSON.stringify({ revoke_others: revoke }),
      }),
      env,
      {} as ExecutionContext,
    );
}
const fixtureRotate = "https://api.turso.tech/v1/organizations/fixture-org/databases/space/auth/rotate";
const fixtureMint =
  "https://api.turso.tech/v1/organizations/fixture-org/databases/space/auth/tokens?expiration=90d&authorization=full-access";
test("Settings cannot revoke protected staged/active tokens but may mint without revoking", async (t) => {
  const f = await fx(t);
  const sends: string[] = [];
  const req = await keysFixture(t, f, (async (url: string, init: RequestInit) => {
    sends.push(url);
    assert.equal(url, fixtureMint);
    assert.equal(init.method, "POST");
    return Response.json({ jwt: "fixture-only-new-token" });
  }) as typeof fetch);
  const rejected = await req(true);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error, "database_revoke_blocked");
  assert.deepEqual(sends, []);
  await operatorInstallation(f.env, "apply", f.ports);
  assert.equal((await req(true)).status, 409);
  assert.deepEqual(sends, []);
  const token = await req(false);
  assert.equal(token.status, 200);
  assert.equal((await token.json()).token, "fixture-only-new-token");
  assert.deepEqual(sends, [fixtureMint]);
});
test("Settings claims rotation before egress; staging and a second revoke wait for definite ACK", async (t) => {
  const f = await fx(t, undefined, undefined, false);
  let started = () => {};
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  let finish = () => {};
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const calls: string[] = [];
  const req = await keysFixture(t, f, (async (url: string) => {
    calls.push(url);
    if (url === fixtureRotate) {
      started();
      await pending;
      return new Response(null, { status: 204 });
    }
    assert.equal(url, fixtureMint);
    return Response.json({ jwt: "fixture-only-new-token" });
  }) as typeof fetch);
  const stage = (pin: string, raw: string) =>
    f.c.sql.prepare("INSERT INTO ai_hosted_installation_policy VALUES(?,'owner','solo',2,?)").run(pin, raw);
  const r = req(true);
  await entered;
  assert.deepEqual(
    { ...f.c.sql.prepare("SELECT generation,pending FROM ai_hosted_database_rotation").get() },
    { generation: 1, pending: 1 },
  );
  const updatedRaw = JSON.stringify({ ...f.e, workspaceTokenGeneration: 1 });
  const updatedPin = await sha256(updatedRaw);
  assert.throws(() => stage(updatedPin, updatedRaw));
  assert.equal((await req(true)).status, 409);
  finish();
  assert.equal((await r).status, 200);
  assert.deepEqual(calls, [fixtureRotate, fixtureMint]);
  assert.throws(() => stage(f.pin, JSON.stringify(f.e)));
  stage(updatedPin, updatedRaw);
  f.env.AI_HOSTED_INSTALLATION_SHA256 = updatedPin;
  assert.equal((await req(true)).status, 409);
  assert.deepEqual(await operatorInstallation(f.env, "apply", f.ports), {
    state: "enrolled_runtime_still_paused",
    generation: 2,
  });
});
test("uncertain Settings rotation leaves a durable pending fence; missing migration cannot rotate", async (t) => {
  const f = await fx(t, undefined, undefined, false);
  const calls: string[] = [];
  const req = await keysFixture(t, f, (async (url: string) => {
    calls.push(url);
    if (url === fixtureRotate) throw Error("fixture transport lost");
    return Response.json({ jwt: "fixture-only-new-token" });
  }) as typeof fetch);
  assert.equal((await req(true)).status, 409);
  assert.equal((await req(true)).status, 409);
  assert.equal((await f.c.db.one("SELECT pending FROM ai_hosted_database_rotation"))?.pending, 1);
  assert.equal((await req(false)).status, 200);
  f.c.sql.exec("DROP TRIGGER ai_hosted_policy_rotation_fence");
  assert.equal((await req(true)).status, 409);
  assert.deepEqual(calls, [fixtureRotate, fixtureMint]);
});

for (const [scenario, status, redirected] of [
  ["accepted", 202, false],
  ["redirect", 307, false],
  ["followed redirect", 200, true],
] as const) {
  test(`nonfinal platform ${scenario} cannot clear the durable rotation fence or mint`, async (t) => {
    const f = await fx(t, undefined, undefined, false);
    const calls: string[] = [];
    const req = await keysFixture(t, f, (async (url: string, init: RequestInit) => {
      assert.equal(init.redirect, "error");
      calls.push(url);
      assert.equal(url, fixtureRotate);
      const res = new Response(null, {
        status,
        ...(status === 307 ? { headers: { Location: "https://fixture.invalid/not-rotate" } } : {}),
      });
      Object.defineProperty(res, "redirected", { value: redirected });
      return res;
    }) as typeof fetch);
    assert.equal((await req(true)).status, 409);
    assert.equal((await req(true)).status, 409);
    assert.deepEqual(calls, [fixtureRotate]);
    assert.equal((await f.c.db.one("SELECT pending FROM ai_hosted_database_rotation"))?.pending, 1);
  });
}
test("case-insensitive database-name aliases prevent both staging and Settings revocation", async (t) => {
  const f = await fx(t, undefined, undefined, false);
  f.c.sql.exec(
    "INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('alias','alias@fixture.invalid','SPACE','https://other-fixture.turso.io','now')",
  );
  const req = await keysFixture(t, f, (async () =>
    assert.fail("ambiguous database may not contact the platform")) as typeof fetch);
  assert.equal((await req(true)).status, 409);
  assert.throws(() =>
    f.c.sql
      .prepare("INSERT INTO ai_hosted_installation_policy VALUES(?,'owner','solo',2,?)")
      .run(f.pin, JSON.stringify(f.e)),
  );
  assert.equal(await f.c.db.one("SELECT pending FROM ai_hosted_database_rotation"), undefined);
});
