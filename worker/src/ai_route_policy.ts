import type { AiStage } from "../../shared/ai.ts";
import type {
  aiGrants,
  GrantControlFacts,
  GrantLease,
  GrantRecord,
  GrantReservationProof,
  GrantRoute,
} from "./ai_grants.ts";

/** Offline Worker coordinator. Inputs and policies are Worker-resolved metadata, never job JSON.
 * Prepare and validate the E renderer's content and adapter dependencies before entering this layer.
 * The single-shot transport must perform no persistent reads, retries, or route discovery. */
type GrantChecks = Pick<ReturnType<typeof aiGrants>, "prepareReservation" | "checkForReservation">;
export type RouteSource = { kind: string; id: string; revision: string; classes: readonly string[] };
export type RouteUnit = {
  workspaceId: string;
  stage: AiStage;
  unitId: string;
  primary: RouteSource;
  context: readonly RouteSource[];
};
export type RoutePolicy = {
  currentRoute: GrantRoute;
  poolApproved: boolean;
  termsPermit: boolean;
  compatible: boolean;
  allowedClasses: readonly string[];
  billing: "unknown" | "known_nonbillable" | "paid";
  paidEnabled: boolean;
  /** Conservative bound for the actual rendered request including the adapter's enforced max output. */
  tokenBound: number;
  contextLimit: number;
  costMicros: number | null;
  budgetMicros: number | null;
};
export type Reservation = Readonly<{
  attemptId: string;
  unitKey: string;
  grantId: string;
  position: number;
  connectionId: string;
  credentialRevision: number;
  budgetPolicyId: string;
  tokenBound: number;
  costMicros: number;
  sourceKeys: readonly string[];
}>;
type FailureBilling = "not_charged" | "possibly_charged" | "charged";
type Status =
  | "reserved"
  | "not_sent"
  | "safe_failure"
  | "unavailable"
  | "quota"
  | "invalid_key"
  | "blocked"
  | "uncertain"
  | "accepted"
  | "checkpointed";

/** A serializable transaction projection, scoped to ONE workspace. The production store must persist
 * every change before returning, roll back throws, and serialize overlapping sources and budget
 * counters across all runs/isolates. No TTL on holds/tombstones. Never persist prompts or completions. */
export class RouteLedger {
  sequence = 0;
  readonly attempts = new Map<string, Reservation>();
  readonly status = new Map<string, Status>();
  /** Separate known sent failures from uncertain delivery; never infer spend from reserved micros. */
  readonly failureBilling = new Map<string, FailureBilling>();
  readonly completed = new Map<string, string>();
  readonly unitHolds = new Map<string, string>();
  readonly sourceHolds = new Map<string, string>();
  readonly grantAttempts = new Map<string, number>();
  readonly grantTokens = new Map<string, number>();
  readonly budgetReserved = new Map<string, number>();
  readonly routeSpend = new Map<string, number>();
  readonly cursors = new Map<string, number>();
  readonly coolUntil = new Map<string, number>();
  readonly quotaUntil = new Map<string, number>();
  readonly invalidCredentials = new Set<string>();
}
export type RouteAuthority = {
  grant: GrantRecord | null;
  facts: GrantControlFacts | null;
  /** Current control-owned caps for this immutable grant, not options accepted from the runner. */
  caps: { attempts: number; tokens: number; deadlineMs: number };
  /** True only for the exact prepared E manifest, current revisions, context and enabled AI stage. */
  inputsCurrent: boolean;
  /** Within this same snapshot: null unless enabled, with a matching current credential and
   * policies for this specific rendered payload and provider/account/model. No asynchronous reads. */
  policy(connectionId: string): RoutePolicy | null;
};
export interface RouteStore {
  atomic<T>(unit: RouteUnit, grantId: string, edit: (ledger: RouteLedger, authority: RouteAuthority) => T): Promise<T>;
}
export type SendOutcome<A> =
  | { kind: "accepted"; reply: A }
  | { kind: "not_sent" }
  | { kind: "blocked" }
  | { kind: "uncertain" }
  | { kind: "safe_failure" | "invalid_key"; billing?: FailureBilling }
  | { kind: "unavailable" | "quota"; billing?: FailureBilling; retryAfterMs?: number };
/** Failure outcomes that allow another route require a trusted adapter's definitive classification: an explicit upstream
 * rejection, not an ambiguous delivery or a lost successful result. A paid rejection permits fallback only
 * on positive adapter evidence of no charge; absence of billing data is not proof. All sent failures
 * retain their conservative reservations. Never route around a refusal. */
export type SingleSend<A> = (route: GrantRoute, attemptId: string) => Promise<SendOutcome<A>>;
export interface GuardedReceipts {
  /** Return only a strongly consistent, validated, applied receipt for this exact logical unit. */
  read(unit: RouteUnit): Promise<string | null>;
}
const key = (...parts: (string | number)[]) => JSON.stringify(parts);
const natural = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const positive = (x: unknown): x is number => natural(x) && x > 0;
const label = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
const used = (m: Map<string, number>, k: string) => m.get(k) ?? 0;
const fits = (n: number, delta: number, cap: number) =>
  natural(cap) && natural(n) && natural(delta) && delta <= cap - n;
const srcKey = (s: RouteSource) => key(s.kind, s.id, s.revision);
const allSources = (u: RouteUnit) => [u.primary, ...u.context];
const unitKey = (u: RouteUnit) => key(u.workspaceId, u.stage, u.unitId);
function validUnit(u: RouteUnit) {
  return (
    label(u.workspaceId) &&
    label(u.unitId) &&
    Array.isArray(u.context) &&
    allSources(u).every(
      (s) =>
        s &&
        [s.kind, s.id, s.revision].every(label) &&
        Array.isArray(s.classes) &&
        s.classes.length > 0 &&
        s.classes.every(label),
    )
  );
}
type Action =
  | { state: "pending" | "held" | "complete" | "refresh_receipt" }
  | { state: "send"; route: GrantRoute; reservation: Reservation };
function release(l: RouteLedger, a: Reservation) {
  if (l.unitHolds.get(a.unitKey) !== a.attemptId || !a.sourceKeys.every((k) => l.sourceHolds.get(k) === a.attemptId)) {
    throw new Error("route hold conflict");
  }
  l.unitHolds.delete(a.unitKey);
  for (const k of a.sourceKeys) l.sourceHolds.delete(k);
}
function checkpoint(l: RouteLedger, unit: string, receipt: string) {
  if (l.completed.get(unit) === receipt) return true;
  const a = l.attempts.get(receipt);
  if (!a || a.unitKey !== unit || l.status.get(receipt) !== "accepted" || l.unitHolds.get(unit) !== receipt)
    return false;
  release(l, a);
  l.completed.set(unit, receipt);
  l.status.set(receipt, "checkpointed");
  return true;
}
function reserve(
  l: RouteLedger,
  auth: RouteAuthority,
  u: RouteUnit,
  lease: GrantLease,
  grants: GrantChecks,
  proof: GrantReservationProof,
  receipt: string | null,
  now: number,
): Action {
  const unit = unitKey(u),
    grant = lease.appRunId;
  if (receipt !== null) return { state: checkpoint(l, unit, receipt) ? "complete" : "held" };
  if (l.completed.has(unit)) return { state: "refresh_receipt" };
  if (l.unitHolds.has(unit)) return { state: "held" };
  const sources = allSources(u),
    sourceKeys = [srcKey(u.primary)];
  // Fence the unresolved primary revision, not shared read-only context. Never resend a held
  // primary as required context either; optional context may be omitted by the trusted renderer.
  if (sources.some((s) => l.sourceHolds.has(srcKey(s)))) return { state: "held" };
  const f = auth.facts,
    r = auth.grant,
    caps = auth.caps;
  if (
    !r ||
    !f ||
    f.fence.workspaceId !== u.workspaceId ||
    auth.inputsCurrent !== true ||
    !positive(now) ||
    !positive(caps.deadlineMs) ||
    now >= caps.deadlineMs ||
    !fits(used(l.grantAttempts, grant), 1, caps.attempts)
  )
    return { state: "pending" };
  const selection = r.selection.stages.find((s) => s.stage === u.stage);
  if (!selection) return { state: "pending" };
  const cursor = key(grant, unit);
  for (let i = used(l.cursors, cursor); i < selection.routes.length; i++) {
    const frozen = selection.routes[i];
    if (!frozen) continue;
    const id = frozen.connectionId,
      p = auth.policy(id);
    if (
      p?.poolApproved !== true ||
      p.termsPermit !== true ||
      p.compatible !== true ||
      !Array.isArray(p.allowedClasses) ||
      !sources.every((s) => s.classes.every((c) => p.allowedClasses.includes(c))) ||
      !positive(p.tokenBound) ||
      !fits(0, p.tokenBound, p.contextLimit) ||
      !fits(used(l.grantTokens, grant), p.tokenBound, caps.tokens) ||
      now < used(l.coolUntil, id) ||
      now < used(l.quotaUntil, id) ||
      l.invalidCredentials.has(key(id, frozen.credentialRevision))
    )
      continue;
    const checked = grants.checkForReservation(
      { ...f, nextSend: { stage: u.stage, position: i, route: p.currentRoute } },
      r,
      lease,
      proof,
    );
    if (!checked.ok) continue;
    const route = checked.value.route,
      spendKey = key(grant, id);
    let cost = 0;
    if (p.billing === "paid") {
      if (
        p.paidEnabled !== true ||
        !positive(p.costMicros) ||
        !natural(p.budgetMicros) ||
        !fits(used(l.budgetReserved, route.budgetPolicyId), p.costMicros, p.budgetMicros) ||
        !fits(used(l.routeSpend, spendKey), p.costMicros, route.maxSpendMicros)
      )
        continue;
      cost = p.costMicros;
    } else if (p.billing !== "known_nonbillable") continue;
    if (!fits(l.sequence, 1, Number.MAX_SAFE_INTEGER)) throw new Error("route attempt identity exhausted");
    const attemptId = key(u.workspaceId, ++l.sequence);
    const a: Reservation = {
      attemptId,
      unitKey: unit,
      grantId: grant,
      position: i,
      connectionId: id,
      credentialRevision: route.credentialRevision,
      budgetPolicyId: route.budgetPolicyId,
      tokenBound: p.tokenBound,
      costMicros: cost,
      sourceKeys,
    };
    if (l.attempts.has(attemptId)) throw new Error("route attempt identity collision");
    l.attempts.set(attemptId, a);
    l.status.set(attemptId, "reserved");
    l.unitHolds.set(unit, attemptId);
    for (const k of sourceKeys) l.sourceHolds.set(k, attemptId);
    l.grantAttempts.set(grant, used(l.grantAttempts, grant) + 1);
    l.grantTokens.set(grant, used(l.grantTokens, grant) + a.tokenBound);
    l.budgetReserved.set(a.budgetPolicyId, used(l.budgetReserved, a.budgetPolicyId) + cost);
    l.routeSpend.set(spendKey, used(l.routeSpend, spendKey) + cost);
    l.cursors.set(cursor, i + 1);
    return { state: "send", route, reservation: a };
  }
  return { state: "pending" };
}
const expiry = (now: number, delay: number) =>
  positive(now) && natural(delay) && fits(now, delay, Number.MAX_SAFE_INTEGER) ? now + delay : Number.MAX_SAFE_INTEGER;
function settle<A>(l: RouteLedger, a: Reservation, route: GrantRoute, result: SendOutcome<A>, now: number) {
  if (l.status.get(a.attemptId) !== "reserved" || l.unitHolds.get(a.unitKey) !== a.attemptId)
    throw new Error("route reservation changed");
  const id = a.connectionId,
    grant = a.grantId;
  switch (result?.kind) {
    case "accepted":
      l.status.set(a.attemptId, "accepted");
      return "checkpoint";
    case "blocked":
      l.status.set(a.attemptId, "blocked");
      return "held";
    case "not_sent": {
      l.grantAttempts.set(grant, used(l.grantAttempts, grant) - 1);
      l.grantTokens.set(grant, used(l.grantTokens, grant) - a.tokenBound);
      l.budgetReserved.set(a.budgetPolicyId, used(l.budgetReserved, a.budgetPolicyId) - a.costMicros);
      const k = key(grant, id);
      l.routeSpend.set(k, used(l.routeSpend, k) - a.costMicros);
      break;
    }
    case "unavailable": {
      const ms = result.retryAfterMs ?? 0;
      if (route.provider === "gemini")
        l.coolUntil.set(id, Math.max(used(l.coolUntil, id), expiry(now, natural(ms) ? Math.max(900_000, ms) : NaN)));
      break;
    }
    case "quota": {
      const ms = result.retryAfterMs;
      l.quotaUntil.set(id, Math.max(used(l.quotaUntil, id), positive(ms) ? expiry(now, ms) : Number.MAX_SAFE_INTEGER));
      break;
    }
    case "invalid_key":
      l.invalidCredentials.add(key(id, a.credentialRevision));
      break;
    case "safe_failure":
      break;
    default:
      l.status.set(a.attemptId, "uncertain");
      return "held";
  }
  l.status.set(a.attemptId, result.kind);
  if (result.kind !== "not_sent") {
    // RoutePolicy only admits known-nonbillable routes at zero cost; paid bounds are strictly positive.
    const evidence = result.billing;
    const billing =
      evidence === "not_charged" || evidence === "charged" || evidence === "possibly_charged"
        ? evidence
        : evidence === undefined && a.costMicros === 0
          ? "not_charged"
          : "possibly_charged";
    l.failureBilling.set(a.attemptId, billing);
    if (billing !== "not_charged") return "held";
  }
  release(l, a);
  return "next";
}

/** Send at most the selected stage's frozen candidates, in order, for ONE prepared logical unit.
 * Null work/lease = idle or source-only. A store or receipt outage never authorizes fallback.
 * A successful reply is ephemeral and unvalidated. The runner performs guarded validation/apply;
 * until its exact remote receipt is confirmed, the source and logical-unit holds remain in place. */
export async function sendUnitForValidation<A>(
  store: RouteStore,
  receipts: GuardedReceipts,
  clock: () => number,
  send: SingleSend<A>,
  work: RouteUnit | null,
  grant: GrantLease | null,
  grants: GrantChecks,
  evidence: unknown,
): Promise<"pending" | "held" | "complete" | { state: "needs_validation"; attemptId: string; reply: A }> {
  if (!work || !grant || !validUnit(work)) return "pending";
  const u = structuredClone(work),
    lease = structuredClone(grant);
  try {
    const proof = await grants.prepareReservation(evidence);
    if (!proof) return "pending";
    const receipt = await receipts.read(u);
    for (;;) {
      const action = await store.atomic(u, lease.appRunId, (l, auth) =>
        reserve(l, auth, u, lease, grants, proof, receipt, clock()),
      );
      if (action.state === "refresh_receipt") {
        // A remote apply + control reconciliation may have committed after the first read. This
        // path cannot send; missing, different, or unreadable evidence keeps the tombstone fenced.
        return reconcileUnitReceipt(store, receipts, u, lease.appRunId);
      }
      if (action.state !== "send") return action.state;
      // Reservation is the final authoritative operation before this one and only transport call.
      const a = action.reservation;
      let result: SendOutcome<A>;
      try {
        result = await send({ ...action.route }, a.attemptId);
      } catch {
        result = { kind: "uncertain" };
      }
      const next = await store.atomic(u, lease.appRunId, (l) => settle(l, a, action.route, result, clock()));
      if (next === "held") return "held";
      if (next === "checkpoint") {
        if (result.kind !== "accepted" || result.reply == null) return "held";
        return { state: "needs_validation", attemptId: a.attemptId, reply: result.reply };
      }
    }
  } catch {
    return "held";
  }
}

/** Internal coordinator callback after runner apply; never trust its claimed receipt/attempt as evidence.
 * Re-read the exact unit from the authoritative workspace receipt store. No outbound send possible. */
export async function reconcileUnitReceipt(
  store: RouteStore,
  receipts: GuardedReceipts,
  unit: RouteUnit,
  grantId: string,
) {
  if (!validUnit(unit) || !label(grantId)) return "held";
  const u = structuredClone(unit);
  try {
    const receipt = await receipts.read(u);
    if (!receipt) return "held";
    return (await store.atomic(u, grantId, (l) => checkpoint(l, unitKey(u), receipt))) ? "complete" : "held";
  } catch {
    return "held";
  }
}
