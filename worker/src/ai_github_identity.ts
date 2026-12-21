// Hosted identity adapter for a direct GitHub Actions job. Verification is not a spend grant.
// The deployment's trusted control service supplies policy and a separate release attestation reader.
import { type GithubJobTrust, type GithubKeySnapshot, githubGrantVerifier } from "./ai_oidc.ts";

const ISSUER = "https://token.actions.githubusercontent.com";
// Fixed from the publisher's /.well-known/openid-configuration; never use a URL from a bearer or caller.
const JWKS = `${ISSUER}/.well-known/jwks`;
const SNAPSHOT_MS = 60_000;
const TIMEOUT_MS = 5_000;
const BACKOFF_MS = 3_000;
const MAX_BYTES = 96 * 1024;
type Options = { fetcher?: typeof fetch; clock?: () => number };
type Trust = Pick<GithubJobTrust, "policy" | "attestedRelease">;

function object(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function stamp(n: number) {
  return Number.isSafeInteger(n) && n > 0;
}

async function boundedDocument(res: Response): Promise<unknown> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + dec.decode());
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      text += dec.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function importKeys(doc: unknown): Promise<ReadonlyMap<string, CryptoKey> | null> {
  if (!object(doc) || !Array.isArray(doc.keys) || doc.keys.length < 1 || doc.keys.length > 32) return null;
  const result = new Map<string, CryptoKey>();
  for (const k of doc.keys) {
    if (
      !object(k) ||
      typeof k.kid !== "string" ||
      !/^[A-Za-z0-9_.-]{1,160}$/u.test(k.kid) ||
      result.has(k.kid) ||
      k.kty !== "RSA" ||
      (k.alg !== undefined && k.alg !== "RS256") ||
      (k.use !== undefined && k.use !== "sig") ||
      (k.key_ops !== undefined && !(Array.isArray(k.key_ops) && k.key_ops.length === 1 && k.key_ops[0] === "verify")) ||
      ["d", "p", "q", "dp", "dq", "qi", "oth"].some((field) => Object.hasOwn(k, field)) ||
      typeof k.n !== "string" ||
      !/^[A-Za-z0-9_-]{342,1366}$/u.test(k.n) ||
      typeof k.e !== "string" ||
      !/^[A-Za-z0-9_-]{1,12}$/u.test(k.e)
    )
      return null;
    // Import only public components from this fixed publisher. Do not follow certificate or key URLs.
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: k.n, e: k.e, alg: "RS256", key_ops: ["verify"], ext: false },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    if (!("modulusLength" in key.algorithm) || key.algorithm.modulusLength < 2048) return null;
    result.set(k.kid, key);
  }
  return result;
}

/** Keep no snapshot past either our short trust window or a shorter positive publisher cache lifetime.
 * no-cache/no-store and max-age=0 responses can service this request but are not cached between calls. */
function freshness(headers: Headers, start: number) {
  const cc = (headers.get("cache-control") ?? "")
    .toLowerCase()
    .split(",")
    .map((x) => x.trim());
  const maybeAge = headers.get("age");
  if (maybeAge !== null && !/^\d{1,10}$/u.test(maybeAge)) return null;
  const date = headers.get("date");
  const issued = date === null ? start : Date.parse(date);
  if (!Number.isFinite(issued)) return null;
  const age = Math.max(0, start - issued, Number(maybeAge ?? "0") * 1000);
  let reuse = !cc.some((s) => /^(?:private|no-cache|no-store)\b/u.test(s));
  let lifetime = SNAPSHOT_MS;
  for (const name of ["max-age", "s-maxage"]) {
    const entries = cc.filter((s) => s.split("=", 1)[0]?.trim() === name);
    if (!entries.length) continue;
    const match = /^(?:max-age|s-maxage)\s*=\s*(?:(\d{1,10})|"(\d{1,10})")$/u.exec(entries[0] ?? "");
    if (entries.length !== 1 || !match) return null;
    const ms = Number(match[1] ?? match[2]) * 1000;
    if (!ms) reuse = false;
    lifetime = Math.min(lifetime, ms || TIMEOUT_MS);
  }
  const expires = headers.get("expires");
  if (expires === "0" || expires === "-1") {
    reuse = false; // Conventional "already expired" marker: limit use to this fresh no-store fetch.
    if (Number(maybeAge ?? "0") !== 0) return null;
  } else if (expires !== null) {
    const deadline = Date.parse(expires);
    if (!Number.isFinite(deadline) || deadline <= start) return null;
    lifetime = Math.min(lifetime, deadline - issued, deadline - start + age);
  }
  if (!reuse) lifetime = Math.min(lifetime, TIMEOUT_MS);
  return lifetime > age ? { reuse, expiresAt: start + lifetime - age } : null;
}

export function hostedGithubGrantVerifier(trust: Trust, options: Options = {}) {
  const fetcher = options.fetcher ?? fetch;
  const clock = options.clock ?? Date.now;
  let cache: GithubKeySnapshot | null = null;
  // An isolate may serve several requests: never share a pending fetch, Response or body between them.
  // Each cold request owns its I/O, with a bounded number of simultaneous fixed-origin refreshes.
  let refreshing = 0;
  let generation = 0;
  let published = 0;
  let failedAt = 0;

  async function load(start: number, ticket: number): Promise<GithubKeySnapshot | null> {
    const response = await fetcher(JWKS, {
      headers: { Accept: "application/json" },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const fresh = freshness(response.headers, start);
    if (response.status !== 200 || response.redirected || response.url !== JWKS || !fresh) {
      await response.body?.cancel();
      return null;
    }
    const keys = await importKeys(await boundedDocument(response));
    const end = clock();
    if (!keys || !stamp(end) || end < start || end >= fresh.expiresAt || end - start >= TIMEOUT_MS) return null;
    const snapshot = { issuer: ISSUER, validFrom: start, expiresAt: fresh.expiresAt, keys } as const;
    // An older request finishing after a later refresh must not reinstall a superseded keyset.
    if (ticket < published) return null;
    published = ticket;
    cache = fresh.reuse ? snapshot : null;
    return snapshot;
  }

  return githubGrantVerifier(
    {
      policy: trust.policy,
      attestedRelease: (id) => trust.attestedRelease(id),
      keySnapshot() {
        const now = clock();
        if (!stamp(now)) return null;
        if (cache && now >= cache.validFrom && now < cache.expiresAt) return cache;
        cache = null; // No stale key fallback, even when the issuer is down.
        if (failedAt && now >= failedAt && now - failedAt < BACKOFF_MS) return null;
        if (refreshing >= 4) return null;
        refreshing++;
        const ticket = ++generation;
        return load(now, ticket)
          .catch(() => null)
          .then((keys) => {
            if (ticket >= published) failedAt = keys ? 0 : clock();
            return keys;
          })
          .finally(() => {
            refreshing--;
          });
      },
    },
    clock,
  );
}
