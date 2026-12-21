import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { HostedGrants } from "../src/ai_grant_store.ts";
import { type HostedConsentPort, queueHostedRun } from "../src/ai_hosted_runs.ts";
import { buildTranscriptProviderRequest, providerCatalog } from "../src/ai_providers.ts";
import { aiCredentialPurpose } from "../src/ai_settings.ts";
import { executeHostedTranscript } from "../src/ai_transcript_gateway.ts";
import { b64url, seal, sha256 } from "../src/crypto.ts";
import { migrations } from "../src/migrations.gen.ts";
import { workspace } from "./money_fixture.ts";

const recipe = "transcript.extract.legacy-yaml:v1",
  origin = "https://worker.invalid/ai/runner",
  future = 4_000_000_000_000,
  md = "b".repeat(64),
  classes = ["transcripts", "identity", "project_vocabulary"],
  principal = { ownerId: "person", workspaceId: "w" };
const release = `sha256:${md}`,
  messages = [{ role: "user" as const, content: "ONLY SYNTHETIC TRANSCRIPT" }];
const work = {
  stage: "transcript_extraction" as const,
  primary: {
    source_kind: "transcript",
    source_id: "file",
    source_revision: "rev",
    plan_id: "c".repeat(64),
    unit_id: "d".repeat(64),
    ordinal: 0,
    start_byte: 0,
    end_byte: 12,
  },
  context: [] as [],
};
const one = async (t: TestContext, geminiProtocol = "generate_content") => {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected real network"));
  sql.exec("PRAGMA foreign_keys=ON");
  for (const m of migrations.control) for (const s of m.statements) sql.exec(s);
  const secret = b64url(new Uint8Array(32).fill(41)),
    digest = await sha256(JSON.stringify(messages));
  sql.exec(`INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('person','demo@invalid','w','unused','now');
 INSERT INTO ai_settings_versions VALUES('person',2);INSERT INTO ai_runtime_workspaces VALUES('w','person',1,1);
 INSERT INTO ai_hosted_installations VALUES('w',1,'demo/repo','42','8','r-12','${"a".repeat(40)}','${release}','${origin}',2,6000,${future});
 INSERT INTO ai_presets VALUES('person','chosen','saved order',2,0); INSERT INTO ai_bindings VALUES('person','interactive','transcript_extraction',NULL,1);
 INSERT INTO ai_preview_authority_heads VALUES('person','w','file',5,${future});
 INSERT INTO ai_consent_previews VALUES('preview','person','w','file','chosen','${md}',${future},'confirmed',NULL)`);
  for (const [n, id] of ["ignored", "first", "second"].entries()) {
    const native = n === 1,
      model = native ? "gemini-helium" : "@cf/meta/llama-3.1-8b-instruct";
    sql
      .prepare("INSERT INTO ai_connections VALUES('person',?,?, ?,?,?, ?,?,0,7,2,5)")
      .run(
        id,
        id,
        native ? "gemini" : "cloudflare",
        native ? geminiProtocol : "chat_completions",
        model,
        native ? null : "9".repeat(32),
        n ? 1 : 0,
      );
    sql.prepare("INSERT INTO ai_preset_routes VALUES('person','chosen',?,?)").run(n, id);
    sql
      .prepare("INSERT INTO ai_credentials VALUES('person',?,2,1,?)")
      .run(id, await seal(secret, aiCredentialPurpose("person", id, 2, 1), `fixture-${id}`));
    sql
      .prepare(
        "INSERT INTO ai_runtime_approvals VALUES('person',?,'pool','data','budget',9,1,7,2,5,'known_nonbillable',?)",
      )
      .run(id, JSON.stringify(classes));
    sql.prepare("INSERT INTO ai_hosted_route_bounds VALUES('person',?,9,?,1,40960,100,2000,8000)").run(id, future);
  }
  const consents: HostedConsentPort = {
    prepareConsumption: async () => ({
      sourceRevision: "rev",
      metadataRevision: md,
      renderDigest: digest,
      authorityGeneration: 5,
      authorityValidUntilMs: future,
      expiresMs: future,
      settingsRevision: 2,
      target: { stage: work.stage, source_id: "file", preset_override_id: "chosen" },
      presetId: "chosen",
      presetRevision: 2,
      approvedConnectionIds: ["first", "second"],
      approvedDataClasses: classes,
      paid: false,
      frozenDigest: md,
      guard: { sql: "EXISTS(SELECT 1 FROM ai_consent_previews WHERE consumed_by_run IS NULL)" },
      mark: { sql: "UPDATE ai_consent_previews SET consumed_by_run=? WHERE consumed_by_run IS NULL", args: [] },
    }),
  };
  const make = consents.prepareConsumption;
  consents.prepareConsumption = async (p, id, run) => {
    const a = await make(p, id, run);
    a.mark.args = [run];
    return a;
  };
  const intent = await queueHostedRun(db, consents, principal, "confirmed");
  assert.ok(intent);
  const run = intent.runId,
    verified = {
      issuer: "https://token.actions.githubusercontent.com",
      repositoryId: "42",
      workflowRef: "demo/repo/.github/workflows/hosted-ai.yml@refs/tags/r-12",
      workflowSha: "a".repeat(40),
      ref: "refs/tags/r-12",
      event: "workflow_dispatch" as const,
      releaseDigest: release,
      audience: origin,
      githubRunId: "78",
      githubAttempt: 1,
      expiresAt: future,
    };
  const grants = new HostedGrants(db, { verify: async () => verified });
  assert.ok(await grants.freeze(run));
  sql
    .prepare("INSERT INTO ai_runtime_dispatch_intents VALUES(?,1,'nonce','42','demo/repo','r-12','8',?,?)")
    .run(run, "a".repeat(40), release);
  sql.prepare("INSERT INTO ai_runtime_dispatches VALUES(?,'42','78',1,1,0,0)").run(run);
  assert.ok(await grants.bind(run));
  const claim = await grants.claim(principal, run, "fixture");
  assert.ok(claim);
  const leaseHash = await sha256(claim.token);
  const actor = {
    ...principal,
    runId: run,
    generation: 1,
    leaseHash,
    repositoryId: "42",
    githubRunId: "78",
    githubAttempt: 1,
    releaseDigest: release,
    expiresAt: claim.expiresAt,
  };
  const manifest = {
    ...principal,
    sourceId: "file",
    recipe,
    work,
    metadataRevision: md,
    messageSha256: digest,
    settingsVersion: 9,
    requiredClasses: classes,
  } as const;
  const calls: { url: string; init: RequestInit }[] = [];
  type Get = (url: string, init: RequestInit) => Promise<Response>;
  const exec = async (
    fetcher: Get,
    patch: Partial<typeof actor> = {},
    verify = async (): Promise<typeof actor | null> => ({ ...actor, ...patch }),
  ) =>
    executeHostedTranscript({
      db,
      verify,
      render: async () => ({ manifest, messages }),
      vault: (v) => (v === 1 ? secret : null),
      fetcher: async (url, init) => {
        calls.push({ url, init });
        return fetcher(url, init);
      },
    });
  return { exec, calls, sql, db, digest, run, actor };
};
function json(url: string, status: number, body: unknown, headers: Record<string, string> = {}) {
  const response = new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "content-type": "application/json" },
  });
  Object.defineProperty(response, "url", { value: url });
  return response;
}
const rejected = (url: string) => json(url, 503, { error: { status: "UNAVAILABLE", code: 503 } });
const accepted = (url: string) =>
  json(url, 200, { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "fixture output" } }] });
test("real user-only recipe encodes exact input without invented instruction across catalog", () => {
  for (const m of providerCatalog()) {
    const w = buildTranscriptProviderRequest(
      { ...m, account_id: m.provider === "cloudflare" ? "4".repeat(32) : null },
      recipe,
      messages,
      100,
    );
    assert.ok(w);
    const b = JSON.parse(w.body);
    if (m.protocol === "generate_content") {
      assert.equal(b.systemInstruction, undefined);
      assert.deepEqual(b.contents, [{ role: "user", parts: [{ text: messages[0]?.content }] }]);
    } else assert.deepEqual(b.input ?? b.messages, messages);
  }
});
test("in saved order a known-nonbillable definitive 503 advances once; unknown delivery, accepted and lost replies stay held", async (t) => {
  const f = await one(t);
  const out = await f.exec(async (url, init) => {
    assert.equal(init.redirect, "error");
    const h = new Headers(init.headers);
    if (url.includes("googleapis")) {
      assert.equal(h.get("x-goog-api-key"), "fixture-first");
      return rejected(url);
    }
    assert.equal(h.get("authorization"), "Bearer fixture-second");
    return accepted(url);
  });
  assert.equal(out.kind, "accepted");
  if (out.kind !== "accepted") return;
  assert.equal(out.proof.message_sha256, f.digest);
  assert.deepEqual(
    f.calls.map((x) => new URL(x.url).hostname),
    ["generativelanguage.googleapis.com", "api.cloudflare.com"],
  );
  assert.deepEqual(
    f.sql
      .prepare(
        "SELECT grant_ordinal,position,status FROM ai_hosted_transcript_attempts JOIN ai_runtime_attempts USING(attempt_id) ORDER BY position",
      )
      .all()
      .map((r) => [r.grant_ordinal, r.position, r.status]),
    [
      [0, 1, "unavailable"],
      [1, 2, "accepted"],
    ],
  );
  assert.equal(f.sql.prepare("SELECT count(*) n FROM ai_runtime_route_blocks WHERE cooldown_until_ms>0").get()?.n, 1);
  assert.deepEqual(
    Object.values(f.sql.prepare("SELECT used_attempts,reserved_tokens FROM ai_runtime_grants").get() ?? {}),
    [2, 4000],
  );
  assert.equal(
    f.sql.prepare("SELECT reply_digest FROM ai_hosted_transcript_attempts WHERE grant_ordinal=1").get()?.reply_digest,
    await sha256("fixture output"),
  );
  assert.equal((await f.exec(() => assert.fail("cannot send again"))).kind, "held");
});
test("Gemini chat compatibility receives the same precise canonical unavailability treatment", async (t) => {
  const f = await one(t, "chat_completions");
  const result = await f.exec(async (url, init) => {
    if (url.includes("googleapis")) {
      assert.match(url, /openai\/chat\/completions$/);
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-first");
      return rejected(url);
    }
    return accepted(url);
  });
  assert.equal(result.kind, "accepted");
  assert.equal(f.calls.length, 2);
  assert.equal(
    f.sql.prepare("SELECT a.status FROM ai_runtime_attempts a WHERE a.position=1").get()?.status,
    "unavailable",
  );
});
test("Gemini RESOURCE_EXHAUSTED is not proof of hard quota", async (t) => {
  for (const protocol of ["generate_content", "chat_completions"]) {
    for (const retryAfter of [null, "0", "unspecified", "99999999999999999999", "3600"]) {
      await t.test(`${protocol}: ${retryAfter ?? "absent"}`, async (st) => {
        const f = await one(st, protocol);
        const result = await f.exec(async (url) => {
          if (url.includes("googleapis"))
            return json(
              url,
              429,
              { error: { code: 429, status: "RESOURCE_EXHAUSTED" } },
              retryAfter === null ? {} : { "retry-after": retryAfter },
            );
          return accepted(url);
        });
        const usable = retryAfter === "3600";
        assert.equal(result.kind, usable ? "accepted" : "held");
        assert.equal(f.calls.length, usable ? 2 : 1);
        const block = f.sql
          .prepare("SELECT cooldown_until_ms,quota_until_ms FROM ai_runtime_route_blocks WHERE connection_id='first'")
          .get();
        if (usable) {
          assert.equal(block?.quota_until_ms, 0);
          assert.ok(Number(block?.cooldown_until_ms) >= Date.now() + 3_599_000);
        } else assert.equal(block, undefined);
      });
    }
  }
});
test("changed live binding/order after consent is not consulted; an alternate alone works, no debit for skipped route", async (t) => {
  const f = await one(t);
  f.sql.exec(
    "UPDATE ai_connections SET enabled=0 WHERE id='first';UPDATE ai_settings_versions SET revision=3;DELETE FROM ai_preset_routes;",
  );
  assert.equal((await f.exec(async (url) => accepted(url))).kind, "accepted");
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0]?.url ?? "", /api.cloudflare.com/);
  assert.equal(f.sql.prepare("SELECT used_attempts FROM ai_runtime_grants").get()?.used_attempts, 1);
});
test("ambiguous failure never releases or switches provider even across overlapping requests", async (t) => {
  const f = await one(t),
    fail = async () => {
      throw Error("fixture lost response");
    };
  const all = await Promise.all([f.exec(fail), f.exec(fail)]);
  assert.equal(f.calls.length, 1);
  assert.ok(all.every((x) => x.kind === "held"));
  assert.equal((await f.exec(fail)).kind, "held");
  assert.equal(f.calls.length, 1);
});
test("wrong actor, unapproved/expired or revoked grant, unknown terms/token caps, stale input and paid routes cannot send", async (t) => {
  for (const [name, cmd] of [
    ["different owner", ""],
    ["revoked", "UPDATE ai_runtime_grants SET revoked=1"],
    ["stale scope", "UPDATE ai_preview_authority_heads SET generation=2"],
    ["terms", "UPDATE ai_hosted_route_bounds SET terms_permit=0"],
    ["no token ceiling", "DELETE FROM ai_hosted_route_bounds"],
    ["no quota", "UPDATE ai_hosted_route_bounds SET total_tokens=99999"],
    ["budget", "UPDATE ai_runtime_grants SET used_attempts=max_attempts"],
    ["window", "UPDATE ai_hosted_route_bounds SET valid_until_ms=1"],
    ["stale input", "UPDATE ai_hosted_intents SET render_digest=printf('%064d',0)"],
    ["paid", "UPDATE ai_runtime_approvals SET billing='paid'"],
    ["unbound lease", "UPDATE ai_hosted_intents SET lease_hash=NULL"],
  ]) {
    await t.test(name, async (st) => {
      const f = await one(st);
      if (cmd) f.sql.exec(cmd);
      assert.equal((await f.exec(() => assert.fail("no egress"), cmd ? {} : { ownerId: "other" })).kind, "pending");
      assert.equal(f.calls.length, 0);
      assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM ai_runtime_attempts").get()?.n, 0);
    });
  }
});
test("CAS rechecks changes between selection and reservation", async (t) => {
  const f = await one(t);
  let flip = true;
  const tx = f.db.tx.bind(f.db);
  t.mock.method(f.db, "tx", async (...params: Parameters<typeof tx>) => {
    if (flip && params[1] && params[0].some((s) => s.sql.includes("ai_hosted_route_cursor"))) {
      flip = false;
      f.sql.exec("UPDATE ai_runtime_workspaces SET enabled=0");
    }
    return tx(...params);
  });
  assert.equal((await f.exec(() => assert.fail("revoked before write"))).kind, "held");
  assert.equal(f.calls.length, 0);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM ai_runtime_attempts").get()?.n, 0);
});
test("lost reservation response after commit holds without any egress or replay", async (t) => {
  const f = await one(t);
  const tx = f.db.tx.bind(f.db);
  let lose = true;
  t.mock.method(f.db, "tx", async (...args: Parameters<typeof tx>) => {
    const rows = await tx(...args);
    if (lose && args[1] && args[0].some((s) => s.sql.includes("INSERT INTO ai_hosted_route_cursor"))) {
      lose = false;
      throw Error("fixture lost ack");
    }
    return rows;
  });
  assert.equal((await f.exec(() => assert.fail("lost db acknowledgement"))).kind, "held");
  assert.equal(f.sql.prepare("SELECT count(*) n FROM ai_runtime_work_holds").get()?.n, 1);
  assert.equal((await f.exec(() => assert.fail("existing hold"))).kind, "held");
  assert.equal(f.calls.length, 0);
});
test("mixed, malformed, oversized, redirected or unpinned responses cannot advance", async (t) => {
  const ok = '{"error":{"code":503,"status":"UNAVAILABLE"}}';
  for (const [caseName, raw, pinned, redirect] of [
    ["duplicate", String.raw`{"error":{"code":451,"\u0063ode":503,"status":"UNAVAILABLE"}}`, true, false],
    ["generic 503", '{"error":{"code":503}}', true, false],
    ["mixed refusal", `${ok.slice(0, -1)},"refusal":true}`, true, false],
    ["conflicting type", '{"error":{"code":503,"status":"UNAVAILABLE","type":"refusal"}}', true, false],
    ["mixed success", `${ok.slice(0, -1)},"choices":[]}`, true, false],
    ["wrong URL", ok, false, false],
    ["redirected", ok, true, true],
    ["too large", ok + " ".repeat(256 * 1024), true, false],
  ] as const) {
    await t.test(caseName, async (st) => {
      const f = await one(st);
      const result = await f.exec(async (url) => {
        const r = new Response(raw, { status: 503, headers: { "content-type": "application/json" } });
        Object.defineProperties(r, {
          url: { value: pinned ? url : "https://fixture.invalid" },
          redirected: { value: redirect },
        });
        return r;
      });
      assert.equal(result.kind, "held");
      assert.equal(f.calls.length, 1);
      assert.equal(f.sql.prepare("SELECT status FROM ai_runtime_attempts").get()?.status, "uncertain");
    });
  }
});
test("lease invalidation after response retains accepted evidence but does not return reply", async (t) => {
  const f = await one(t);
  f.sql.exec("UPDATE ai_connections SET enabled=0 WHERE id='first'");
  let alive = true;
  const result = await f.exec(
    async (url) => {
      alive = false;
      f.sql.exec("UPDATE ai_runtime_grants SET revoked=1");
      return accepted(url);
    },
    {},
    async () => (alive ? f.actor : null),
  );
  assert.deepEqual(result, { kind: "held" });
  assert.equal(f.calls.length, 1);
  assert.equal(f.sql.prepare("SELECT status FROM ai_runtime_attempts").get()?.status, "accepted");
  assert.equal(f.sql.prepare("SELECT count(*) n FROM ai_runtime_work_holds").get()?.n, 1);
});
