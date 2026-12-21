// Offline integration contract, NOT a hosted endpoint, transport, production recipe or spend store.
// One trusted, whole, plain transcript, one frozen fixture route, one scripted response. No fetch or fallback.
import type { aiGrants, GrantLease, GrantReservationProof, GrantRoute } from "./ai_grants.ts";
import type { InputRequest, InputScope, InputSnapshot, PartRef } from "./ai_inputs.ts";
import { buildProviderRequest, parseProviderReply } from "./ai_providers.ts";
import { renderUnit } from "./ai_render.ts";
import { type RouteStore, type RouteUnit, reconcileUnitReceipt, sendUnitForValidation } from "./ai_route_policy.ts";

export type TranscriptReceipt = {
  run: { workspace_id: string; app_run_id: string };
  claim_generation: number;
  attempt_id: string;
  work: InputRequest;
};

type Deps = {
  grants: ReturnType<typeof aiGrants>;
  clock: () => number;
  sources: InputSnapshot;
  // The injected store supplies F's single transaction, including live input/route authorization
  // for the exact rendered work. R's current hold-only store does not implement this contract.
  store: RouteStore;
  // Independent, strongly consistent workspace read, never the job's claimed receipt.
  readApplied: (work: InputRequest) => Promise<TranscriptReceipt | null>;
};

const partFields = [
  "source_kind",
  "source_id",
  "source_revision",
  "plan_id",
  "unit_id",
  "ordinal",
  "start_byte",
  "end_byte",
] as const;
function exactReceipt(r: TranscriptReceipt, work: InputRequest, workspace: string, lease: GrantLease) {
  return (
    r.run.workspace_id === workspace &&
    r.run.app_run_id === lease.appRunId &&
    r.claim_generation === lease.claimGeneration &&
    typeof r.attempt_id === "string" &&
    r.attempt_id.trim().length > 0 &&
    r.attempt_id.length <= 2048 &&
    r.work.stage === work.stage &&
    Array.isArray(r.work.context) &&
    r.work.context.length === 0 &&
    partFields.every((k) => r.work.primary[k] === work.primary[k])
  );
}

/** Construct internally from a trusted pre-dispatch snapshot, never from caller-supplied scope, lease,
 * route, provider response or receipt. A stale/uncertain input or receipt never authorizes a second send.
 * This deliberately doesn't attest completions across runs or generations. */
export async function prepareOfflineTranscript(
  deps: Deps,
  trusted: {
    scope: InputScope;
    lease: GrantLease;
    route: GrantRoute;
    accountId: string | null;
    evidence: unknown;
    maxOutputTokens: number;
    // Pure fixture wire response; neither a URL nor an injected transport.
    scripted: { expectedUrl: string; expectedBody: string; status: number; body: string };
  },
  request: unknown,
) {
  const { scope, lease, route, accountId, maxOutputTokens, scripted } = structuredClone({
    scope: trusted.scope,
    lease: trusted.lease,
    route: trusted.route,
    accountId: trusted.accountId,
    maxOutputTokens: trusted.maxOutputTokens,
    scripted: trusted.scripted,
  });
  const evidence = trusted.evidence;
  if (
    scope.stage !== "transcript_extraction" ||
    scope.context.length !== 0 ||
    scope.primary.source_kind !== "transcript" ||
    scope.primary.ordinal !== 0 ||
    scope.primary.start_byte !== 0 ||
    scope.allowed_classes.length !== 1 ||
    scope.allowed_classes[0] !== "transcripts"
  )
    return null;

  // No runner-provided bytes, messages, prompt roles, models, grant, optional context, or endpoints.
  const whole: InputSnapshot = {
    async readCurrent(w, k, id) {
      const rows = await deps.sources.readCurrent(w, k, id);
      if (rows.length !== 1) return [];
      const row = rows[0];
      // E also supports long multipart sources. This receipt adapter supports one whole unit only.
      return row &&
        typeof row.text === "string" &&
        row.text.length <= 8192 &&
        new TextEncoder().encode(row.text).length === scope.primary.end_byte
        ? [row]
        : [];
    },
  };
  const rendered = await renderUnit(whole, scope, request);
  if (rendered.status !== "ready") return null;
  const e = rendered.evidence[0];
  if (
    !e ||
    rendered.evidence.length !== 1 ||
    e.alias !== "s1" ||
    e.classes.length !== 1 ||
    e.classes[0] !== "transcripts"
  )
    return null;
  const r = e.ref;
  const unit: RouteUnit = {
    stage: scope.stage,
    workspaceId: e.workspace_id,
    unitId: r.unit_id,
    primary: { kind: r.source_kind, id: r.source_id, revision: r.source_revision, classes: e.classes },
    context: [],
  };
  const work: InputRequest = { stage: scope.stage, primary: { ...r }, context: [] };
  const option = { provider: route.provider, protocol: route.protocol, model: route.model };
  const wire = buildProviderRequest({ ...option, account_id: accountId }, rendered.messages, maxOutputTokens);
  if (!wire) return null;
  let scriptedCalls = 0;
  function operation() {
    let observed: TranscriptReceipt | null = null;
    let receiptProof: GrantReservationProof | null = null;
    const receipts = {
      async read() {
        const receipt = await deps.readApplied(structuredClone(work));
        if (receipt !== null && !exactReceipt(receipt, work, unit.workspaceId, lease)) throw Error("receipt conflict");
        observed = receipt && structuredClone(receipt);
        if (observed) {
          receiptProof = await deps.grants.prepareReservation(evidence);
          if (!receiptProof) throw Error("unverified receipt caller");
        }
        return observed?.attempt_id ?? null;
      },
    };
    const store: RouteStore = {
      atomic(u, run, edit) {
        return deps.store.atomic(u, run, (ledger, auth) => {
          // F's public receipt interface is just an attempt ID; check its recorded run and claim too.
          if (observed) {
            const a = ledger.attempts.get(observed.attempt_id);
            if (
              !a ||
              a.grantId !== lease.appRunId ||
              auth.facts?.fence.workspaceId !== u.workspaceId ||
              !receiptProof ||
              !deps.grants.checkForReservation(
                {
                  ...auth.facts,
                  nextSend: { stage: u.stage, position: a.position, route },
                },
                auth.grant,
                lease,
                receiptProof,
              ).ok
            )
              throw Error("control receipt conflict");
          }
          return edit(ledger, {
            ...auth,
            policy(id) {
              const p = auth.policy(id);
              // Never reserve an unprepared route, including another connection using the same tuple.
              return p &&
                id === route.connectionId &&
                (Object.keys(route) as (keyof GrantRoute)[]).every((k) => route[k] === p.currentRoute[k])
                ? p
                : null;
            },
          });
        });
      },
    };
    return {
      store,
      receipts,
      completed() {
        return observed ? { kind: "completed" as const, receipt: observed } : ("held" as const);
      },
    };
  }
  return {
    get scriptedCalls() {
      return scriptedCalls;
    },
    async execute() {
      const op = operation();
      const result = await sendUnitForValidation<string>(
        op.store,
        op.receipts,
        deps.clock,
        async () => {
          scriptedCalls++;
          // Consume the actual encoded request, without exporting its bytes or calling a transport.
          if (wire.url !== scripted.expectedUrl || wire.body !== scripted.expectedBody) return { kind: "uncertain" };
          return parseProviderReply(option, scripted.status, scripted.body);
        },
        unit,
        lease,
        deps.grants,
        evidence,
      );
      if (result === "complete") return op.completed();
      if (typeof result === "string") return result;
      return {
        kind: "accepted" as const,
        receipt: {
          run: { workspace_id: unit.workspaceId, app_run_id: lease.appRunId },
          claim_generation: lease.claimGeneration,
          attempt_id: result.attemptId,
          work: structuredClone(work),
        },
        evidence: [["s1", { ...r }]] satisfies [string, PartRef][],
        reply: result.reply,
      };
    },
    async reconcile() {
      const op = operation();
      return (await reconcileUnitReceipt(op.store, op.receipts, unit, lease.appRunId)) === "complete"
        ? op.completed()
        : ("held" as const);
    },
  };
}
