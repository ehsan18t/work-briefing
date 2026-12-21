import type { GrantJobVerifier, VerifiedGrantJob } from "./ai_grants.ts";
import { fromB64url } from "./crypto.ts";

const ISSUER = "https://token.actions.githubusercontent.com";
// An audience identifier only, never a network destination. Set from this deployment's canonical HTTPS origin.
const AUDIENCE_PATH = "/ai/runner";
const RSA = "RSASSA-PKCS1-v1_5";
const MAX_JWT_SECONDS = 600;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ascii = new TextEncoder();

type Dispatch = Pick<VerifiedGrantJob, "repositoryId" | "githubRunId" | "githubAttempt">;
type Policy = Pick<VerifiedGrantJob, "audience" | "repositoryId" | "workflowRef" | "ref"> & { subject: string };

/** Authenticated issuer key snapshot, assembled by trusted Worker code only. Never import request-supplied keys. */
export type GithubKeySnapshot = {
  issuer: typeof ISSUER;
  validFrom: number;
  expiresAt: number;
  keys: ReadonlyMap<string, CryptoKey>;
};

/** Independent control-plane evidence for this particular job, not a runner statement. Issuing this record
 * requires proof that the approved collector revision and locked dependencies actually execute unchanged.
 * The GitHub workflow SHA and triggering commit alone cannot establish this. All expiry fields are epoch ms. */
export type GithubReleaseAttestation = Dispatch &
  Pick<VerifiedGrantJob, "audience" | "workflowRef" | "workflowSha" | "ref" | "releaseDigest" | "expiresAt"> & {
    subject: string;
    commitSha: string;
    checkRunId: string;
  };

export type GithubJobTrust = {
  /** Dedicated audience = canonical deployment HTTPS origin + /ai/runner, never supplied by the request. */
  policy: Readonly<Policy>;
  /** Get trusted keys only from the fixed issuer. Never accept a token-provided URL or fetch by kid. */
  keySnapshot(): GithubKeySnapshot | null | Promise<GithubKeySnapshot | null>;
  /** Read only trusted records for this immutable dispatch identity. Missing, ambiguous or revoked => null. */
  attestedRelease(dispatch: Readonly<Dispatch>): Promise<GithubReleaseAttestation | null>;
};

const pos = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const decimal = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 20 && /^[1-9][0-9]*$/u.test(value);
const sha = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);
const label = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 1024 && value.trim() === value;

function deploymentAudience(value: string): boolean {
  if (!label(value)) return false;
  const u = new URL(value);
  return u.protocol === "https:" && value === `${u.origin}${AUDIENCE_PATH}`;
}

function jsonPart(segment: string): Record<string, unknown> | null {
  const obj: unknown = JSON.parse(utf8.decode(fromB64url(segment)));
  return obj && typeof obj === "object" && !Array.isArray(obj) ? (obj as Record<string, unknown>) : null;
}

function rs256(key: CryptoKey): boolean {
  const alg = key.algorithm;
  return (
    key.type === "public" &&
    key.usages.includes("verify") &&
    alg.name === RSA &&
    "modulusLength" in alg &&
    alg.modulusLength >= 2048 &&
    alg.hash?.name === "SHA-256"
  );
}

function tokenWindow(c: Record<string, unknown>, now: number): number | null {
  const { iat, nbf, exp } = c;
  if (
    !pos(now) ||
    !pos(iat) ||
    !pos(nbf) ||
    !pos(exp) ||
    !Number.isSafeInteger(exp * 1000) ||
    iat >= exp ||
    nbf >= exp ||
    exp - iat > MAX_JWT_SECONDS ||
    Math.max(iat, nbf) * 1000 > now ||
    exp * 1000 <= now
  )
    return null;
  return exp * 1000;
}

/** Verifier for a direct GitHub workflow_dispatch job. Only accepts the compact token itself.
 * Does not persist tokens, issue a grant or authenticate an API route on its own. */
export function githubGrantVerifier(trust: GithubJobTrust, clock: () => number): GrantJobVerifier {
  const p = Object.freeze({ ...trust.policy });
  return {
    async verify(evidence): Promise<VerifiedGrantJob | null> {
      try {
        if (
          !decimal(p.repositoryId) ||
          !deploymentAudience(p.audience) ||
          !label(p.subject) ||
          !label(p.ref) ||
          !label(p.workflowRef) ||
          !p.workflowRef.endsWith(`@${p.ref}`)
        )
          return null;
        if (typeof evidence !== "string" || evidence.length > 16_384) return null;
        const parts = evidence.split(".");
        if (parts.length !== 3 || !parts.every((s) => s.length > 0 && /^[A-Za-z0-9_-]+$/u.test(s))) return null;
        const [header, payload, signature] = parts as [string, string, string];
        const h = jsonPart(header);
        // x5t is an optional informational thumbprint; only the issuer's local kid mapping chooses a key.
        if (
          h?.alg !== "RS256" ||
          h.typ !== "JWT" ||
          !label(h.kid) ||
          Object.keys(h).some((k) => !["alg", "typ", "kid", "x5t", "x5t#S256"].includes(k))
        )
          return null;
        const keys = await trust.keySnapshot();
        const now = clock();
        if (
          !keys ||
          keys.issuer !== ISSUER ||
          !pos(now) ||
          !pos(keys.validFrom) ||
          !pos(keys.expiresAt) ||
          now < keys.validFrom ||
          now >= keys.expiresAt
        )
          return null;
        const key = keys.keys.get(h.kid);
        if (
          !key ||
          !rs256(key) ||
          !(await crypto.subtle.verify(RSA, key, fromB64url(signature), ascii.encode(`${header}.${payload}`)))
        )
          return null;

        const c = jsonPart(payload);
        if (
          !c ||
          c.iss !== ISSUER ||
          c.aud !== p.audience ||
          c.sub !== p.subject ||
          c.repository_id !== p.repositoryId ||
          c.workflow_ref !== p.workflowRef ||
          c.ref !== p.ref ||
          c.event_name !== "workflow_dispatch" ||
          !sha(c.workflow_sha) ||
          !sha(c.sha) ||
          !decimal(c.check_run_id) ||
          !decimal(c.run_id) ||
          !decimal(c.run_attempt) ||
          !pos(Number(c.run_attempt))
        )
          return null;
        // This verifier is for a direct workflow. Do not silently attribute a different reusable workflow to it.
        if (
          (c.job_workflow_ref !== undefined || c.job_workflow_sha !== undefined) &&
          (c.job_workflow_ref !== c.workflow_ref || c.job_workflow_sha !== c.workflow_sha)
        )
          return null;
        const tokenExpiry = tokenWindow(c, now);
        if (tokenExpiry === null) return null;
        const dispatch = Object.freeze({
          repositoryId: p.repositoryId,
          githubRunId: c.run_id,
          githubAttempt: Number(c.run_attempt),
        });
        const release = await trust.attestedRelease(dispatch);
        if (
          !release ||
          release.repositoryId !== dispatch.repositoryId ||
          release.githubRunId !== dispatch.githubRunId ||
          release.githubAttempt !== dispatch.githubAttempt ||
          release.checkRunId !== c.check_run_id ||
          release.audience !== p.audience ||
          release.subject !== p.subject ||
          release.ref !== p.ref ||
          release.workflowRef !== p.workflowRef ||
          release.workflowSha !== c.workflow_sha ||
          release.commitSha !== c.sha ||
          typeof release.releaseDigest !== "string" ||
          !/^sha256:[a-f0-9]{64}$/u.test(release.releaseDigest) ||
          !pos(release.expiresAt)
        )
          return null;
        const expiresAt = Math.min(tokenExpiry, keys.expiresAt, release.expiresAt);
        const end = clock();
        if (!pos(end) || end < now || end >= expiresAt) return null;
        return Object.freeze({
          issuer: ISSUER,
          audience: p.audience,
          ...dispatch,
          workflowRef: p.workflowRef,
          workflowSha: c.workflow_sha,
          ref: p.ref,
          event: "workflow_dispatch",
          releaseDigest: release.releaseDigest,
          expiresAt,
        });
      } catch {
        return null;
      }
    },
  };
}
