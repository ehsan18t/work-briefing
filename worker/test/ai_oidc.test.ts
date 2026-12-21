import assert from "node:assert/strict";
import { test } from "node:test";
import { aiGrants } from "../src/ai_grants.ts";
import {
  type GithubJobTrust,
  type GithubKeySnapshot,
  type GithubReleaseAttestation,
  githubGrantVerifier,
} from "../src/ai_oidc.ts";

// Synthetic only. Keys are generated in memory for this test process; no remote lookup, live token or secret.
const RSA = "RSASSA-PKCS1-v1_5";
const define = { name: RSA, modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" };
const [keys, other] = await Promise.all([
  crypto.subtle.generateKey(define, false, ["sign", "verify"]),
  crypto.subtle.generateKey(define, false, ["sign", "verify"]),
]);
const now = 1_800_000_000_000;
const seconds = now / 1000;
const issuer = "https://token.actions.githubusercontent.com";
const p = {
  audience: "https://briefing.example/ai/runner",
  repositoryId: "420",
  subject: "repo:fixture/test:ref:refs/heads/main",
  ref: "refs/heads/main",
  workflowRef: "fixture/test/.github/workflows/refresh.yml@refs/heads/main",
};
const claims = {
  iss: issuer,
  aud: p.audience,
  sub: p.subject,
  repository_id: p.repositoryId,
  workflow_ref: p.workflowRef,
  ref: p.ref,
  workflow_sha: "a".repeat(40),
  sha: "b".repeat(40),
  event_name: "workflow_dispatch",
  run_id: "12345678901234567890",
  run_attempt: "2",
  check_run_id: "987",
  iat: seconds - 10,
  nbf: seconds - 30,
  exp: seconds + 290,
};
const attestation: GithubReleaseAttestation = {
  audience: p.audience,
  repositoryId: p.repositoryId,
  githubRunId: claims.run_id,
  githubAttempt: 2,
  checkRunId: claims.check_run_id,
  subject: p.subject,
  ref: p.ref,
  workflowRef: p.workflowRef,
  workflowSha: claims.workflow_sha,
  commitSha: claims.sha,
  releaseDigest: `sha256:${"c".repeat(64)}`,
  expiresAt: now + 101_000,
};
const snapshot: GithubKeySnapshot = {
  issuer,
  validFrom: now - 1000,
  expiresAt: now + 102_000,
  keys: new Map([["fixture", keys.publicKey]]),
};
const header = { typ: "JWT", alg: "RS256", kid: "fixture" };
const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
async function jwt(
  changes: Record<string, unknown> = {},
  headers: Record<string, unknown> = {},
  signer = keys.privateKey,
) {
  const compact = `${encode({ ...header, ...headers })}.${encode({ ...claims, ...changes })}`;
  const signature = await crypto.subtle.sign(RSA, signer, new TextEncoder().encode(compact));
  return `${compact}.${Buffer.from(signature).toString("base64url")}`;
}
function fixture(trust: Partial<GithubJobTrust> = {}, clock = () => now) {
  return githubGrantVerifier(
    { policy: p, keySnapshot: () => snapshot, attestedRelease: async () => attestation, ...trust },
    clock,
  );
}

test("signed direct job bridges to grant service without forwarding the JWT or other claims", async () => {
  const verifier = fixture({
    attestedRelease: async (d) => {
      assert.deepEqual(d, { repositoryId: p.repositoryId, githubRunId: claims.run_id, githubAttempt: 2 });
      return attestation;
    },
  });
  const evidence = await jwt(
    { actor: "not part of identity", releaseDigest: "not authoritative" },
    { x5t: "informational" },
  );
  const expected = {
    issuer,
    audience: p.audience,
    repositoryId: p.repositoryId,
    workflowRef: p.workflowRef,
    workflowSha: claims.workflow_sha,
    ref: p.ref,
    event: "workflow_dispatch",
    githubRunId: claims.run_id,
    githubAttempt: 2,
    releaseDigest: attestation.releaseDigest,
    expiresAt: attestation.expiresAt,
  };
  assert.deepEqual(await verifier.verify(evidence), expected);
  const explicitWorkflow = await jwt({ job_workflow_ref: claims.workflow_ref, job_workflow_sha: claims.workflow_sha });
  assert.deepEqual(await verifier.verify(explicitWorkflow), expected);
  const grants = aiGrants(
    {
      async transaction() {
        throw Error("preparation does not need a transaction");
      },
    },
    verifier,
    () => now,
  );
  assert.deepEqual(await grants.prepareReservation(evidence), {});
  assert.equal(await grants.prepareReservation(attestation), null);
});

test("untrusted or unparsable credentials don't reach the attestor", async () => {
  let lookups = 0;
  const verifier = fixture({
    attestedRelease: async () => {
      lookups++;
      return attestation;
    },
  });
  for (const value of [
    null,
    {},
    "not a jwt",
    "xx.yy.zz",
    "a".repeat(16_385),
    await jwt({}, {}, other.privateKey),
    await jwt({}, { kid: "not-in-snapshot" }),
    await jwt({}, { alg: "PS256" }),
    await jwt({}, { typ: "other" }),
    await jwt({}, { jku: "fixture:unused" }),
    await jwt({}, { crit: ["feature"] }),
  ]) {
    assert.equal(await verifier.verify(value), null);
  }
  assert.equal(lookups, 0);
});

test("issuer, single audience, exact subject, workflow, ref, repository and dispatch event are pinned", async () => {
  for (const c of [
    { iss: "other" },
    { aud: [p.audience] },
    { aud: "other" },
    { sub: "other" },
    { ref: "refs/heads/other" },
    { workflow_ref: "other" },
    { repository_id: "421" },
    { event_name: "schedule" },
    { workflow_sha: "d".repeat(40) },
    { sha: "d".repeat(40) },
    { run_id: "42" },
    { run_id: 42 },
    { run_attempt: "1" },
    { run_attempt: "2.0" },
    { run_attempt: "9007199254740992" },
    { check_run_id: "986" },
    { check_run_id: undefined },
    { job_workflow_ref: claims.workflow_ref },
    { job_workflow_sha: claims.workflow_sha },
    {
      job_workflow_ref: "fixture/test/.github/workflows/other.yml@refs/heads/main",
      job_workflow_sha: claims.workflow_sha,
    },
  ]) {
    assert.equal(await fixture().verify(await jwt(c)), null, Object.keys(c).join(","));
  }
});

test("require a present, trusted, exact, still-live release attestation including executed content", async () => {
  const token = await jwt({ releaseDigest: attestation.releaseDigest });
  for (const change of [
    { repositoryId: "999" },
    { githubRunId: "9" },
    { audience: "https://other-deployment.example/ai/runner" },
    { githubAttempt: 1 },
    { checkRunId: "1" },
    { subject: "other" },
    { workflowRef: "other" },
    { ref: "other" },
    { workflowSha: "d".repeat(40) },
    { commitSha: "d".repeat(40) },
    { releaseDigest: "" },
    { expiresAt: now },
    { expiresAt: NaN },
  ]) {
    const verifier = fixture({ attestedRelease: async () => ({ ...attestation, ...change }) });
    assert.equal(await verifier.verify(token), null, Object.keys(change).join(","));
  }
  assert.equal(await fixture({ attestedRelease: async () => null }).verify(token), null);
  assert.equal(
    await fixture({
      attestedRelease: async () => {
        throw Error("unavailable");
      },
    }).verify(token),
    null,
  );
});

test("expiry is bounded by the token, issuer key snapshot and independently attested release", async () => {
  const token = await jwt();
  for (const c of [
    { nbf: seconds + 1 },
    { iat: seconds + 1 },
    { exp: seconds },
    { exp: seconds + 601 },
    { exp: "not a timestamp" },
    { exp: Number.MAX_SAFE_INTEGER },
    { nbf: undefined },
  ]) {
    assert.equal(await fixture().verify(await jwt(c)), null);
  }
  assert.equal((await fixture().verify(await jwt({ exp: seconds + 1 })))?.expiresAt, now + 1000);
  assert.equal(
    (await fixture({ keySnapshot: () => ({ ...snapshot, expiresAt: now + 500 }) }).verify(token))?.expiresAt,
    now + 500,
  );
  for (const keySnapshot of [
    () => null,
    () => ({ ...snapshot, validFrom: now + 1 }),
    () => ({ ...snapshot, expiresAt: now }),
    () => ({ ...snapshot, keys: new Map([["fixture", keys.privateKey]]) }),
  ]) {
    assert.equal(await fixture({ keySnapshot }).verify(token), null);
  }
  let current = now;
  assert.equal(
    await fixture(
      {
        attestedRelease: async () => {
          current = attestation.expiresAt;
          return attestation;
        },
      },
      () => current,
    ).verify(token),
    null,
  );
});

test("deployment audience is a dedicated, canonical Worker policy, not GitHub's default owner audience", async () => {
  for (const audience of [
    "https://github.com/fixture",
    "http://briefing.example/ai/runner",
    "https://briefing.example/ai/runner?variant=1",
  ]) {
    const verifier = fixture({
      policy: { ...p, audience },
      attestedRelease: async () => ({ ...attestation, audience }),
    });
    assert.equal(await verifier.verify(await jwt({ aud: audience })), null);
  }
});
