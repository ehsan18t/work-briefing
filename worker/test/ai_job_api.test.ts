import assert from "node:assert/strict";
import { test } from "node:test";
import type { JobReceipt, JobWork } from "../../shared/ai_job_wire.ts";
import { JOB_PATH, TRANSCRIPT_RECIPE } from "../../shared/ai_job_wire.ts";
import type { VerifiedGrantJob } from "../src/ai_grants.ts";
import { type ActiveJob, handleAiJob, type JobApiPorts } from "../src/ai_job_api.ts";

const origin = "https://fixture.invalid";
const base = {
  v: 1,
  request_id: "38d96d06-ab1d-439f-a44c-1d55aa9fe879",
  workspace_id: "private-workspace",
  app_run_id: "run",
};
const generation = 4;
const token = "fixture.job.only";
const capability = "lease_".repeat(8);
const now = 100000;
const work: JobWork = {
  stage: "transcript_extraction",
  primary: {
    source_kind: "transcript",
    source_id: "fixture-file",
    source_revision: "v1",
    plan_id: "e".repeat(64),
    unit_id: "3".repeat(64),
    ordinal: 0,
    start_byte: 0,
    end_byte: 16,
  },
  context: [],
};
const receipt: JobReceipt = {
  workspace_id: base.workspace_id,
  app_run_id: base.app_run_id,
  claim_generation: generation,
  work,
  attempt_id: "attempt",
};
const execute = { ...base, claim_generation: generation, work },
  ack = { ...base, claim_generation: generation, attempt_id: receipt.attempt_id };
const jwtJob: VerifiedGrantJob = {
  audience: `${origin}/ai/runner`,
  issuer: "https://token.actions.githubusercontent.com",
  workflowSha: "1".repeat(40),
  repositoryId: "44",
  ref: "refs/tags/test",
  workflowRef: "fixture/repo/.github/workflows/refresh.yml@refs/tags/test",
  event: "workflow_dispatch",
  releaseDigest: "2".repeat(64),
  githubRunId: "3",
  githubAttempt: 1,
  expiresAt: now + 10000,
};
const actualReply = "file_id: fixture-file\nsummary: Sample\n";
const digest = async (s: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
async function fixture() {
  const calls: string[] = [];
  const accepted = {
    kind: "accepted" as const,
    receipt,
    evidence: [{ alias: "s1" as const, part: work.primary }] as [{ alias: "s1"; part: typeof work.primary }],
    reply: actualReply,
    proof: {
      recipe: TRANSCRIPT_RECIPE,
      message_sha256: "a".repeat(64),
      settings_version: 1,
      reply_sha256: await digest(actualReply),
    },
  };
  const active: ActiveJob = {
    workspace_id: base.workspace_id,
    app_run_id: base.app_run_id,
    claim_generation: generation,
    expires_at_ms: now + 5000,
    async execute(w, id) {
      calls.push("execute");
      assert.deepEqual(w, work);
      assert.equal(id, base.request_id);
      return accepted;
    },
    async reconcile(id) {
      calls.push("reconcile");
      assert.equal(id, receipt.attempt_id);
      return { kind: "completed", receipt, proof: accepted.proof };
    },
  };
  const ports: JobApiPorts = {
    origin,
    now: () => now,
    verifier: {
      async verify(t) {
        calls.push("verify");
        return t === token ? jwtJob : null;
      },
    },
    async claim(j, r, id) {
      calls.push("claim");
      assert.strictEqual(j, jwtJob);
      assert.deepEqual(r, { workspace_id: base.workspace_id, app_run_id: base.app_run_id });
      assert.equal(id, base.request_id);
      return {
        kind: "claimed",
        ...r,
        claim_generation: generation,
        expires_at_ms: now + 5000,
        lease_token: capability,
      };
    },
    async open(j, r, g, c) {
      calls.push("open");
      if (
        j !== jwtJob ||
        r.workspace_id !== base.workspace_id ||
        r.app_run_id !== base.app_run_id ||
        g !== generation ||
        c !== capability
      )
        return null;
      return active;
    },
  };
  return { ports, active, calls, accepted };
}
function request(
  op: keyof typeof JOB_PATH,
  data: unknown,
  opts: { raw?: string; url?: string; method?: string; headers?: Record<string, string> } = {},
) {
  const method = opts.method ?? "POST";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
    ...(op === "claim" ? {} : { "X-Briefing-AI-Lease": capability }),
    ...opts.headers,
  };
  return new Request(opts.url ?? origin + JOB_PATH[op], {
    method,
    headers,
    ...(method === "GET" ? {} : { body: opts.raw ?? JSON.stringify(data) }),
  });
}
test("claim, execute and independent receipt lookup use distinct authenticated capabilities and the agreed Python envelopes", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network"));
  const { ports, calls, accepted } = await fixture();
  const c = await handleAiJob(request("claim", base), ports);
  assert.equal(c.status, 200);
  assert.equal(c.headers.get("cache-control"), "no-store");
  assert.deepEqual(await c.json(), {
    ...base,
    kind: "claimed",
    claim_generation: generation,
    expires_at_ms: now + 5000,
    lease_token: capability,
  });
  const e = await handleAiJob(request("execute", execute), ports);
  assert.deepEqual(await e.json(), { ...base, ...accepted });
  const a = await handleAiJob(request("reconcile", ack), ports);
  assert.deepEqual(await a.json(), { ...base, kind: "completed", receipt, proof: accepted.proof });
  assert.deepEqual(calls, ["verify", "claim", "verify", "open", "execute", "verify", "open", "reconcile"]);
});
test("only exact fixed paths and origin accept JSON job requests; ordinary session and legacy headers do not substitute", async () => {
  const { ports, calls } = await fixture();
  for (const [req, status] of [
    [request("claim", base, { url: `https://other.invalid${JOB_PATH.claim}` }), 404],
    [request("claim", base, { url: `${origin + JOB_PATH.claim}?x=1` }), 404],
    [request("claim", base, { url: `${origin + JOB_PATH.claim}/` }), 404],
    [request("claim", base, { method: "GET" }), 405],
    [request("claim", base, { headers: { Cookie: "session=local" } }), 403],
    [request("claim", base, { headers: { Origin: origin } }), 403],
    [request("claim", base, { headers: { Authorization: "Bearer unrelated" } }), 401],
    [request("claim", base, { headers: { "X-Briefing-AI-Lease": capability } }), 401],
    [request("execute", execute, { headers: { "X-Briefing-AI-Lease": "" } }), 401],
    [request("claim", base, { headers: { "Content-Type": "text/plain" } }), 415],
    [request("claim", base, { headers: { "Content-Encoding": "gzip" } }), 415],
    [request("claim", base, { headers: { "Content-Length": "200000" } }), 413],
  ] as const) {
    const r = await handleAiJob(req, ports);
    assert.equal(r.status, status);
    assert.deepEqual(await r.json(), { error: "unavailable" });
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
  assert.deepEqual(calls, []);
});
test("duplicate, extra, invalid, malformed UTF-8 or oversized bodies never reach job auth or execution", async () => {
  const { ports, calls } = await fixture();
  const raw = JSON.stringify(execute);
  for (const text of [
    raw.replace('"v":1', '"\\u0076":0,"v":1'),
    raw.replace('"start_byte":0', '"start_byte":1,"start_byte":0'),
    raw.replace('"ordinal":0', '"ordinal":false'),
    raw.replace('"context":[]', '"context":[{}]'),
    raw.replace('"stage":"transcript_extraction"', '"stage":"evidence_review"'),
    JSON.stringify({ ...execute, prompt: "private" }),
    raw.replace('"claim_generation":4', '"claim_generation":9999999999999999999999'),
    raw.slice(0, -1),
    raw + " ".repeat(17 * 1024),
  ]) {
    const r = await handleAiJob(request("execute", execute, { raw: text }), ports);
    assert.ok([400, 413].includes(r.status));
  }
  const utf = new Request(origin + JOB_PATH.claim, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: new Uint8Array([0xc2]),
  });
  assert.equal((await handleAiJob(utf, ports)).status, 400);
  assert.deepEqual(calls, []);
});
test("fresh verified identity and live run/lease fences are mandatory for every call", async () => {
  for (const body of [
    { ...execute, workspace_id: "elsewhere" },
    { ...execute, app_run_id: "other" },
    { ...execute, claim_generation: 9 },
    execute,
  ]) {
    const { ports, calls } = await fixture();
    const hdr = body === execute ? { "X-Briefing-AI-Lease": "x".repeat(48) } : {};
    const r = await handleAiJob(request("execute", body, { headers: hdr }), ports);
    assert.equal(r.status, 403);
    assert.deepEqual(calls, ["verify", "open"]);
  }
  const { ports, active, calls } = await fixture();
  active.expires_at_ms = now;
  assert.equal((await handleAiJob(request("execute", execute), ports)).status, 403);
  ports.verifier.verify = async () => null;
  assert.equal((await handleAiJob(request("reconcile", ack), ports)).status, 403);
  assert.ok(!calls.includes("execute"));
  assert.ok(!calls.includes("reconcile"));
});
test("sender returns only receipt-backed verified accepted wire structure; bad proof, source or fence held without echo", async () => {
  for (const mutate of [
    (x: Awaited<ReturnType<typeof fixture>>["accepted"]) => {
      x.proof.reply_sha256 = "b".repeat(64);
    },
    (x: Awaited<ReturnType<typeof fixture>>["accepted"]) => {
      x.receipt = { ...x.receipt, claim_generation: 2 };
    },
    (x: Awaited<ReturnType<typeof fixture>>["accepted"]) => {
      x.evidence = [{ alias: "s1", part: { ...work.primary, source_revision: "different" } }];
    },
    (x: Awaited<ReturnType<typeof fixture>>["accepted"]) => {
      x.reply = "x".repeat(40000);
    },
    (x: Awaited<ReturnType<typeof fixture>>["accepted"]) => {
      Object.assign(x, { provider_debug: "private" });
    },
  ]) {
    const { ports, accepted } = await fixture();
    mutate(accepted);
    const r = await handleAiJob(request("execute", execute), ports);
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { error: "unavailable" });
  }
});
test("ack cannot turn request contents into a receipt; unknown result, wrong attempt or expiry denies result disclosure", async () => {
  const { ports, active, calls, accepted } = await fixture();
  assert.equal(
    (await handleAiJob(request("reconcile", { ...ack, receipt, proof: accepted.proof }), ports)).status,
    400,
  );
  active.reconcile = async () => ({
    kind: "completed",
    receipt: { ...receipt, attempt_id: "different" },
    proof: accepted.proof,
  });
  assert.deepEqual(await (await handleAiJob(request("reconcile", ack), ports)).json(), { ...base, kind: "held" });
  active.reconcile = async () => {
    ports.now = () => now + 6000;
    return { kind: "completed", receipt, proof: accepted.proof };
  };
  const r = await handleAiJob(request("reconcile", ack), ports);
  assert.deepEqual(await r.json(), { ...base, kind: "held" });
  assert.ok(!calls.includes("execute"));
});
test("zero inference for pending and independently completed; errors are redacted", async () => {
  const { ports, active, accepted } = await fixture();
  active.execute = async () => ({ kind: "pending" });
  assert.deepEqual(await (await handleAiJob(request("execute", execute), ports)).json(), { ...base, kind: "pending" });
  const prior = { ...receipt, app_run_id: "prior", claim_generation: 1 };
  active.execute = async () => ({ kind: "completed", receipt: prior, proof: accepted.proof });
  assert.deepEqual(await (await handleAiJob(request("execute", execute), ports)).json(), {
    ...base,
    kind: "completed",
    receipt: prior,
    proof: accepted.proof,
  });
  active.execute = async () => {
    throw Error("fixture private contents");
  };
  const r = await handleAiJob(request("execute", execute), ports);
  assert.equal(r.status, 500);
  assert.deepEqual(await r.json(), { error: "unavailable" });
});

test("a different origin audience or an unrelated lease claim is not a response for this run", async () => {
  const { ports, calls } = await fixture();
  ports.verifier.verify = async () => ({ ...jwtJob, audience: "https://other.invalid/ai/runner" });
  assert.equal((await handleAiJob(request("claim", base), ports)).status, 403);
  assert.deepEqual(calls, []);
  ports.verifier.verify = async () => jwtJob;
  ports.claim = async () => ({
    kind: "claimed",
    workspace_id: "foreign",
    app_run_id: base.app_run_id,
    claim_generation: generation,
    expires_at_ms: now + 1000,
    lease_token: capability,
  });
  const r = await handleAiJob(request("claim", base), ports);
  assert.equal(r.status, 403);
  assert.deepEqual(await r.json(), { error: "unavailable" });
});

test("historical completion and ack require whole independently stored render proof; partial or unverified evidence stays held", async () => {
  const { ports, accepted, active } = await fixture();
  for (const proof of [
    undefined,
    { ...accepted.proof, recipe: "transcript.extract:v1" },
    { ...accepted.proof, settings_version: 0 },
    { ...accepted.proof, message_sha256: "not a digest" },
    { ...accepted.proof, reply_sha256: "" },
    { ...accepted.proof, generated: "unexpected" },
  ]) {
    // Check corrupt pre-R2 or failed adapter outputs despite the TS contract.
    const corrupt = { kind: "completed", receipt, proof } as Awaited<ReturnType<ActiveJob["reconcile"]>>;
    active.execute = async () => corrupt;
    active.reconcile = async () => corrupt;
    assert.deepEqual(await (await handleAiJob(request("execute", execute), ports)).json(), { ...base, kind: "held" });
    assert.deepEqual(await (await handleAiJob(request("reconcile", ack), ports)).json(), { ...base, kind: "held" });
  }
});

test("settlement proof is projected independently, never copied from its request or the current accepted response", async () => {
  const { ports, accepted, active } = await fixture();
  const prior = { ...receipt, app_run_id: "prior", claim_generation: 1 };
  const previous = {
    ...accepted.proof,
    settings_version: 2,
    message_sha256: "c".repeat(64),
    reply_sha256: "f".repeat(64),
  };
  // The wire carries the authoritative prior proof unchanged, so the runner can reject a different
  // prepared render. Do not replace it with current settings, expected proof or a new attempt.
  active.execute = async () => ({ kind: "completed", receipt: prior, proof: previous });
  const res = await handleAiJob(request("execute", execute), ports);
  assert.deepEqual(await res.json(), { ...base, kind: "completed", receipt: prior, proof: previous });
  assert.equal((await handleAiJob(request("execute", { ...execute, proof: previous }), ports)).status, 400);
});
