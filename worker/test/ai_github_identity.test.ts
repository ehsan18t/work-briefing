// Hosted verifier entrypoint against publisher-shaped *synthetic* RSA keys and release control records.
// Tests do not make external calls or persist credentials.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hostedGithubGrantVerifier } from "../src/ai_github_identity.ts";
import type { GithubReleaseAttestation } from "../src/ai_oidc.ts";

const algorithm = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: Uint8Array.of(1, 0, 1),
  hash: "SHA-256",
};
const pair = await crypto.subtle.generateKey(algorithm, false, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "fixture-key", use: "sig" };
const issuer = "https://token.actions.githubusercontent.com";
const jwksUrl = `${issuer}/.well-known/jwks`;
const p = {
  audience: "https://fixture.example/ai/runner",
  repositoryId: "9988",
  ref: "refs/heads/main",
  subject: "repo:demo/app:ref:refs/heads/main",
  workflowRef: "demo/app/.github/workflows/collector.yml@refs/heads/main",
};
const t0 = 1_800_000_000_000;
const attestation: GithubReleaseAttestation = {
  ...p,
  githubRunId: "123",
  githubAttempt: 1,
  commitSha: "c".repeat(40),
  workflowSha: "d".repeat(40),
  checkRunId: "1234",
  releaseDigest: `sha256:${"9".repeat(64)}`,
  expiresAt: t0 + 240_000,
};
async function token(kid = jwk.kid, extras = {}) {
  const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const body =
    enc({ alg: "RS256", typ: "JWT", kid }) +
    "." +
    enc({
      iss: issuer,
      aud: p.audience,
      sub: p.subject,
      repository_id: p.repositoryId,
      event_name: "workflow_dispatch",
      ref: p.ref,
      workflow_ref: p.workflowRef,
      workflow_sha: attestation.workflowSha,
      sha: attestation.commitSha,
      check_run_id: attestation.checkRunId,
      run_id: "123",
      run_attempt: "1",
      iat: t0 / 1000 - 5,
      nbf: t0 / 1000 - 5,
      exp: t0 / 1000 + 300,
      ...extras,
    });
  const sig = await crypto.subtle.sign(algorithm.name, pair.privateKey, Buffer.from(body));
  return `${body}.${Buffer.from(sig).toString("base64url")}`;
}

function response(body = JSON.stringify({ keys: [jwk] }), init: ResponseInit = {}, url = jwksUrl) {
  return Object.defineProperty(new Response(body, init), "url", { value: url });
}
function fixture(responder: () => Response = response) {
  let now = t0;
  let hits = 0;
  let releaseReads = 0;
  let release: GithubReleaseAttestation | null = attestation;
  const v = hostedGithubGrantVerifier(
    {
      policy: p,
      async attestedRelease(id) {
        releaseReads++;
        assert.deepEqual(id, { repositoryId: p.repositoryId, githubRunId: "123", githubAttempt: 1 });
        return release;
      },
    },
    {
      clock: () => now,
      fetcher: async (url, init) => {
        hits++;
        assert.equal(url, jwksUrl);
        assert.equal(init?.redirect, "error");
        assert.equal(init?.cache, "no-store");
        assert.deepEqual([...new Headers(init?.headers).keys()], ["accept"]);
        assert.ok(init?.signal);
        return responder();
      },
    },
  );
  return {
    v,
    hits: () => hits,
    releases: () => releaseReads,
    at: (n: number) => {
      now = n;
    },
    release: (r: GithubReleaseAttestation | null) => {
      release = r;
    },
  };
}

test("verifies publisher-shaped JWKS and reads independent release evidence on each successful token check", async () => {
  const f = fixture();
  const jwt = await token();
  assert.equal(await f.v.verify("invalid"), null);
  assert.equal(f.hits(), 0);
  const verified = await f.v.verify(jwt);
  assert.equal(verified?.githubRunId, "123");
  assert.equal(verified?.releaseDigest, attestation.releaseDigest);
  assert.equal(verified?.expiresAt, t0 + 60_000);
  f.release(null);
  assert.equal(await f.v.verify(await token(jwk.kid, { releaseDigest: attestation.releaseDigest })), null);
  assert.equal(f.hits(), 1);
  assert.equal(f.releases(), 2);
  f.release({ ...attestation, checkRunId: "5678" });
  assert.equal(await f.v.verify(jwt), null);
});
test("never derives a network request from a kid, and never silently uses removed keys on refresh", async () => {
  let removed = false;
  const f = fixture(() => response(JSON.stringify({ keys: [removed ? { ...jwk, kid: "replacement" } : jwk] })));
  const original = await token();
  assert.ok(await f.v.verify(original));
  assert.equal(await f.v.verify(await token("https://wrong.example/keys")), null);
  assert.equal(f.hits(), 1);
  removed = true;
  f.at(t0 + 60_000);
  assert.equal(await f.v.verify(original), null);
  assert.equal(f.hits(), 2);
  assert.ok(await f.v.verify(await token("replacement")));
});
test("honors shorter issuer freshness and never falls back to stale trust on outage", async () => {
  let down = false;
  const f = fixture(() =>
    down
      ? response("", { status: 503 })
      : response(undefined, { headers: { "Cache-Control": "public, max-age=8", Age: "3" } }),
  );
  const jwt = await token();
  assert.equal((await f.v.verify(jwt))?.expiresAt, t0 + 5000);
  down = true;
  f.at(t0 + 5000);
  assert.equal(await f.v.verify(jwt), null);
  assert.equal(await f.v.verify(jwt), null);
  assert.equal(f.hits(), 2);
  down = false;
  f.at(t0 + 9000);
  assert.ok(await f.v.verify(jwt));
  assert.equal(f.hits(), 3);
});
test("never shares no-store or mandatory revalidation responses with later calls", async () => {
  const jwt = await token();
  for (const cc of ["no-cache", "private, no-store", "max-age=0"]) {
    const f = fixture(() => response(undefined, { headers: { "Cache-Control": cc } }));
    assert.ok(await f.v.verify(jwt));
    assert.ok(await f.v.verify(jwt));
    assert.equal(f.hits(), 2);
  }
});
test("rejects incomplete, stale, ambiguous, redirected and oversized issuer responses", async () => {
  const jwt = await token();
  for (const r of [
    () => response("invalid"),
    () => response(" ".repeat(100_000)),
    () => response(undefined, { status: 206 }),
    () => response(undefined, {}, "https://wrong.example/.well-known/jwks"),
    () => Object.defineProperty(response(), "redirected", { value: true }),
    () => response(undefined, { headers: { age: "60" } }),
    () => response(undefined, { headers: { "cache-control": "max-age=1, max-age=9" } }),
    () => response(JSON.stringify({ keys: [jwk, jwk] })),
    () => response(JSON.stringify({ keys: [{ ...jwk, key_ops: ["sign"] }] })),
    () => response(JSON.stringify({ keys: [{ ...jwk, use: "enc" }] })),
    () => response(JSON.stringify({ keys: [{ ...jwk, alg: "PS256" }] })),
    () => response(JSON.stringify({ keys: [{ ...jwk, d: "not-public" }] })),
    () => response(JSON.stringify({ keys: [] })),
    () => response(JSON.stringify({ keys: Array(33).fill(jwk) })),
  ]) {
    const f = fixture(r);
    assert.equal(await f.v.verify(jwt), null);
    assert.equal(f.releases(), 0);
  }
});

test("cold concurrent requests own their fetch; an older request cannot revive superseded keys", async () => {
  const jwt = await token();
  let resolveFirst: ((response: Response) => void) | undefined;
  let n = 0;
  const f = hostedGithubGrantVerifier(
    { policy: p, attestedRelease: async () => attestation },
    {
      clock: () => t0,
      fetcher: async () => {
        n++;
        if (n === 1)
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        return response(JSON.stringify({ keys: [{ ...jwk, kid: "new" }] }));
      },
    },
  );
  const older = f.verify(jwt);
  assert.ok(await f.verify(await token("new")));
  assert.ok(resolveFirst);
  resolveFirst(response());
  assert.equal(await older, null);
  assert.equal(await f.verify(jwt), null);
  assert.equal(n, 2);
});

test("imports public RSA keys without optional alg/use metadata but still verifies only RS256", async () => {
  const minimal = { kty: jwk.kty, kid: jwk.kid, n: jwk.n, e: jwk.e };
  const f = fixture(() => response(JSON.stringify({ keys: [minimal] })));
  assert.ok(await f.v.verify(await token()));
  assert.equal(f.releases(), 1);
});

test("honors a shorter shared cache lifetime and absolute expiration, accounting for age", async () => {
  const jwt = await token();
  const utc = (ms: number) => new Date(ms).toUTCString();
  for (const { headers, remaining } of [
    { headers: new Headers({ Expires: utc(t0 + 3000) }), remaining: 3000 },
    { headers: new Headers({ "Cache-Control": "max-age=60, s-maxage=7", Age: "2" }), remaining: 5000 },
    { headers: new Headers({ Date: utc(t0 - 5000), Expires: utc(t0 + 2000), Age: "6" }), remaining: 1000 },
  ]) {
    const f = fixture(() => response(undefined, { headers }));
    assert.equal((await f.v.verify(jwt))?.expiresAt, t0 + remaining);
  }
  for (const headers of [
    new Headers({ Expires: utc(t0) }),
    new Headers({ "cache-control": "s-maxage=2, max-age=15", Age: "2" }),
    new Headers({ "cache-control": "s-maxage=2", Date: utc(t0 - 3000) }),
    new Headers({ Expires: "0", Age: "2" }),
  ]) {
    const f = fixture(() => response(undefined, { headers }));
    assert.equal(await f.v.verify(jwt), null);
  }
});
