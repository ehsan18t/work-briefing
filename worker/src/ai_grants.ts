import { AI_PROTOCOLS, AI_STAGES, type AiProtocol, type AiProvider, type AiStage } from "../../shared/ai.ts";

/** Offline control-plane state transitions only. Never expose this store to a workflow or a workspace DB. */
export type GrantFence = {
  ownerId: string;
  workspaceId: string;
  appRunId: string;
  /** Monotonic control fences, never reset or reused after cancel/reconnect/re-dispatch. */
  authorizationGeneration: number;
  dispatchGeneration: number;
};

type PinnedJob = {
  issuer: string;
  audience: string;
  repositoryId: string;
  workflowRef: string;
  workflowSha: string;
  ref: string;
  event: "workflow_dispatch";
  /** Trusted release attestation for the code actually executed and its locked dependencies;
   * not a checkout SHA supplied by the job. If the verifier can't establish it, deny. */
  releaseDigest: string;
};
type DispatchId = { githubRunId: string; githubAttempt: number };
/** Only an injected verifier may produce these facts, not JSON from an HTTP request. */
export type VerifiedGrantJob = PinnedJob & DispatchId & { expiresAt: number };
export type GrantJobVerifier = { verify(evidence: unknown): Promise<VerifiedGrantJob | null> };

/** No keys, raw prompts, endpoints or workspace credentials belong in these records. */
export type GrantRoute = {
  connectionId: string;
  connectionRevision: number;
  credentialRevision: number;
  authorizationGeneration: number;
  provider: AiProvider;
  protocol: AiProtocol;
  model: string;
  /** Immutable approved account pool and data-scope revisions. Opaque Worker policy references. */
  poolPolicyId: string;
  dataPolicyId: string;
  budgetPolicyId: string;
  maxSpendMicros: number;
};
export type GrantStage = { stage: AiStage; presetId: string; presetRevision: number; routes: GrantRoute[] };
type Selection = { expiresAt: number; job: PinnedJob; stages: GrantStage[] };
export type GrantLease = { appRunId: string; claimGeneration: number };
export type GrantRecord = {
  fence: GrantFence;
  selection: Selection;
  dispatch: DispatchId | null;
  claimed: { generation: number; expiresAt: number } | null;
  revoked: boolean;
};
export type GrantControlFacts = {
  /** Trusted authority reads: deny if disabled, cancelled, missing/conflicting workspace mirror, etc. */
  gate: "pre_dispatch" | "dispatched" | "denied";
  fence: GrantFence;
  /** Read only before dispatch, from the owner's explicit bindings, including per-route permissions/ceilings. */
  selection: Selection | null;
  /** Uniquely assigned, immutable receipt of a Worker-initiated dispatch for this fence, never a runner assertion. */
  confirmedDispatch: (GrantFence & DispatchId) | null;
  /** Control-owned active app claim, independently tied to this exact dispatch. */
  activeClaim: (GrantFence & DispatchId & { generation: number }) | null;
  /** Set by the Worker attempt coordinator in saved order, never copied from the requesting job.
   * `route` is the current enabled, authorized route; null means deny. */
  nextSend: { stage: AiStage; position: number; route: GrantRoute } | null;
};

type Change<T> = { value: T; save?: GrantRecord };
export interface GrantControlStore {
  /** A serializable control transaction with current authoritative reads and conditional write, including
   * across isolates. Keep consumed/revoked tombstones for the life of the run. Throws must roll back.
   * Pin each GitHub dispatch to at most one app run. Missing authority is null, never a workspace fallback. */
  transaction<T>(
    appRunId: string,
    update: (facts: GrantControlFacts | null, prior: GrantRecord | null) => Change<T>,
  ): Promise<T>;
}

type Result<T> = { ok: true; value: T } | { ok: false; reason: "denied" | "awaiting_binding" };
const deny = <T>(): Change<Result<T>> => ({ value: { ok: false, reason: "denied" } });
const accept = <T>(value: T, save?: GrantRecord): Change<Result<T>> =>
  save ? { value: { ok: true, value }, save } : { value: { ok: true, value } };
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const githubId = (s: string) => typeof s === "string" && /^[1-9]\d*$/.test(s);
const id = (s: string) => typeof s === "string" && s.trim().length > 0;
const fenceKeys = ["ownerId", "workspaceId", "appRunId", "authorizationGeneration", "dispatchGeneration"] as const;
const pinKeys = [
  "issuer",
  "audience",
  "repositoryId",
  "workflowRef",
  "workflowSha",
  "ref",
  "event",
  "releaseDigest",
] as const;
const routeKeys = [
  "connectionId",
  "connectionRevision",
  "credentialRevision",
  "authorizationGeneration",
  "provider",
  "protocol",
  "model",
  "poolPolicyId",
  "dataPolicyId",
  "budgetPolicyId",
  "maxSpendMicros",
] as const;
function matches<T, K extends keyof T>(a: T, b: T, keys: readonly K[]) {
  return keys.every((k) => a[k] === b[k]);
}
function project<T, K extends keyof T>(obj: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(keys.map((k) => [k, obj[k]])) as Pick<T, K>;
}
function snapshot(s: Selection): Selection {
  return {
    expiresAt: s.expiresAt,
    job: project(s.job, pinKeys),
    stages: s.stages.map((p) => ({
      stage: p.stage,
      presetId: p.presetId,
      presetRevision: p.presetRevision,
      routes: p.routes.map((r) => project(r, routeKeys)),
    })),
  };
}
function validFence(f: GrantFence, run: string) {
  return (
    id(run) &&
    f.appRunId === run &&
    id(f.ownerId) &&
    id(f.workspaceId) &&
    positive(f.authorizationGeneration) &&
    positive(f.dispatchGeneration)
  );
}
function validRoute(r: GrantRoute) {
  return (
    [r.connectionId, r.provider, r.protocol, r.model, r.poolPolicyId, r.dataPolicyId, r.budgetPolicyId].every(id) &&
    Object.hasOwn(AI_PROTOCOLS, r.provider) &&
    (AI_PROTOCOLS[r.provider] as readonly string[]).includes(r.protocol) &&
    [r.connectionRevision, r.credentialRevision, r.authorizationGeneration].every(positive) &&
    Number.isSafeInteger(r.maxSpendMicros) &&
    r.maxSpendMicros >= 0
  );
}
function validSelection(s: Selection, now: number) {
  return (
    positive(now) &&
    positive(s.expiresAt) &&
    now < s.expiresAt &&
    s.job.event === "workflow_dispatch" &&
    s.job.issuer === "https://token.actions.githubusercontent.com" &&
    githubId(s.job.repositoryId) &&
    /^([a-f0-9]{40}|[a-f0-9]{64})$/.test(s.job.workflowSha) &&
    /^sha256:[a-f0-9]{64}$/.test(s.job.releaseDigest) &&
    pinKeys.every((k) => id(s.job[k])) &&
    s.stages.length > 0 &&
    new Set(s.stages.map((p) => p.stage)).size === s.stages.length &&
    s.stages.every(
      (p) =>
        AI_STAGES.includes(p.stage) &&
        id(p.presetId) &&
        positive(p.presetRevision) &&
        p.routes.length > 0 &&
        new Set(p.routes.map((r) => r.connectionId)).size === p.routes.length &&
        p.routes.every(validRoute),
    )
  );
}
function consistent(
  f: GrantControlFacts | null,
  r: GrantRecord | null,
  run: string,
  now: number,
): f is GrantControlFacts {
  return (
    !!f &&
    !!r &&
    !r.revoked &&
    f.gate === "dispatched" &&
    validFence(f.fence, run) &&
    matches(f.fence, r.fence, fenceKeys) &&
    positive(now) &&
    now < r.selection.expiresAt
  );
}
function dispatchMatches(a: DispatchId, b: DispatchId) {
  return (
    githubId(a.githubRunId) &&
    positive(a.githubAttempt) &&
    a.githubRunId === b.githubRunId &&
    a.githubAttempt === b.githubAttempt
  );
}
function bound(f: GrantControlFacts, r: GrantRecord) {
  const d = f.confirmedDispatch;
  return !!d && !!r.dispatch && matches(f.fence, d, fenceKeys) && dispatchMatches(r.dispatch, d);
}
function liveClaim(f: GrantControlFacts, r: GrantRecord, job: VerifiedGrantJob, now: number) {
  const c = f.activeClaim;
  return bound(f, r) &&
    r.dispatch &&
    c &&
    positive(c.generation) &&
    matches(f.fence, c, fenceKeys) &&
    dispatchMatches(r.dispatch, c) &&
    dispatchMatches(r.dispatch, job) &&
    matches(r.selection.job, job, pinKeys) &&
    positive(job.expiresAt) &&
    now < job.expiresAt
    ? c
    : null;
}
const LEASE_MS = 5 * 60_000;

export type GrantSendCheck = {
  fence: GrantFence;
  claimGeneration: number;
  stage: AiStage;
  presetId: string;
  presetRevision: number;
  position: number;
  route: GrantRoute;
  expiresAt: number;
};
function checkGrantForReservation(
  f: GrantControlFacts | null,
  r: GrantRecord | null,
  lease: GrantLease,
  job: VerifiedGrantJob,
  now: number,
): Result<GrantSendCheck> {
  if (
    !r ||
    !consistent(f, r, lease.appRunId, now) ||
    !r.claimed ||
    !positive(r.claimed.expiresAt) ||
    now >= r.claimed.expiresAt ||
    !positive(lease.claimGeneration) ||
    lease.claimGeneration !== r.claimed.generation
  )
    return { ok: false, reason: "denied" };
  const c = liveClaim(f, r, job, now),
    next = f.nextSend;
  if (
    !c ||
    c.generation !== lease.claimGeneration ||
    !next ||
    !Number.isSafeInteger(next.position) ||
    next.position < 0
  )
    return { ok: false, reason: "denied" };
  const stage = r.selection.stages.find((s) => s.stage === next.stage);
  const route = stage?.routes[next.position];
  if (!stage || !route || !matches(route, next.route, routeKeys)) return { ok: false, reason: "denied" };
  return {
    ok: true,
    value: {
      fence: project(r.fence, fenceKeys),
      claimGeneration: c.generation,
      stage: stage.stage,
      presetId: stage.presetId,
      presetRevision: stage.presetRevision,
      position: next.position,
      route: project(route, routeKeys),
      expiresAt: Math.min(job.expiresAt, r.claimed.expiresAt),
    },
  };
}

declare const grantReservationProof: unique symbol;
/** Request-local evidence handle, neither a grant nor a send authorization. Not serializable. */
export type GrantReservationProof = { readonly [grantReservationProof]: true };

export function aiGrants(store: GrantControlStore, verifier: GrantJobVerifier, clock: () => number) {
  const prepared = new WeakMap<GrantReservationProof, VerifiedGrantJob>();
  async function verify(evidence: unknown) {
    try {
      const job = await verifier.verify(evidence);
      return job
        ? Object.freeze(project(job, [...pinKeys, "githubRunId", "githubAttempt", "expiresAt"] as const))
        : null;
    } catch {
      return null;
    }
  }

  async function prepareReservation(evidence: unknown): Promise<GrantReservationProof | null> {
    const job = await verify(evidence);
    if (!job) return null;
    const proof = Object.freeze({}) as GrantReservationProof;
    prepared.set(proof, job);
    return proof;
  }

  // Use INSIDE the attempt coordinator's final control transaction with its current authoritative
  // facts. This rechecks the time and every fence; a previously returned check is not a send token.
  function checkForReservation(
    facts: GrantControlFacts | null,
    record: GrantRecord | null,
    lease: GrantLease,
    proof: GrantReservationProof,
  ): Result<GrantSendCheck> {
    const job = prepared.get(proof);
    return job ? checkGrantForReservation(facts, record, lease, job, clock()) : { ok: false, reason: "denied" };
  }

  return {
    prepareReservation,
    checkForReservation,
    /** Internal control calls, not job endpoints. A new attempt needs a fresh, separately frozen app authorization. */
    freeze(run: string) {
      return store.transaction<Result<null>>(run, (f, prior) => {
        if (
          prior ||
          !f ||
          f.gate !== "pre_dispatch" ||
          f.confirmedDispatch ||
          f.activeClaim ||
          !validFence(f.fence, run) ||
          !f.selection ||
          !validSelection(f.selection, clock())
        )
          return deny();
        return accept(null, {
          fence: project(f.fence, fenceKeys),
          selection: snapshot(f.selection),
          dispatch: null,
          claimed: null,
          revoked: false,
        });
      });
    },
    bind(run: string) {
      return store.transaction<Result<null>>(run, (f, r) => {
        if (!r || !consistent(f, r, run, clock())) return deny();
        const d = f.confirmedDispatch;
        if (!d || !matches(f.fence, d, fenceKeys) || !githubId(d.githubRunId) || !positive(d.githubAttempt))
          return deny();
        if (r.dispatch) return bound(f, r) ? accept(null) : deny();
        return accept(null, { ...r, dispatch: { githubRunId: d.githubRunId, githubAttempt: d.githubAttempt } });
      });
    },
    async claim(run: string, evidence: unknown) {
      const job = await verify(evidence);
      if (!job || !id(run)) return deny<GrantLease>().value;
      return store.transaction<Result<GrantLease>>(run, (f, r) => {
        const now = clock();
        if (
          !r ||
          !consistent(f, r, run, now) ||
          r.claimed ||
          !matches(r.selection.job, job, pinKeys) ||
          !positive(job.expiresAt) ||
          now >= job.expiresAt
        )
          return deny();
        if (!r.dispatch) return { value: { ok: false, reason: "awaiting_binding" } };
        const c = liveClaim(f, r, job, now);
        if (!c) return deny();
        return accept(
          { appRunId: run, claimGeneration: c.generation },
          {
            ...r,
            claimed: {
              generation: c.generation,
              expiresAt: Math.min(r.selection.expiresAt, job.expiresAt, now + LEASE_MS),
            },
          },
        );
      });
    },
    /** Internal input to the Worker attempt reservation, NOT a bearer token or permission to send later.
     * Reservation must enforce these fences and independent data/pool/budget checks at the last pre-send step. */
    async beforeSend(lease: GrantLease, evidence: unknown) {
      const proof = await prepareReservation(evidence);
      if (!proof || !id(lease.appRunId)) return deny<GrantSendCheck>().value;
      return store.transaction<Result<GrantSendCheck>>(lease.appRunId, (f, r) => {
        return { value: checkForReservation(f, r, lease, proof) };
      });
    },
    /** Trusted cancel/reconnect handler only. Control denial must commit before reporting success; a
     * workspace mirror alone is insufficient. It cannot recall a request already sent. */
    revoke(run: string) {
      return store.transaction<Result<null>>(run, (_f, r) =>
        !r || r.fence.appRunId !== run ? deny() : r.revoked ? accept(null) : accept(null, { ...r, revoked: true }),
      );
    },
  };
}
