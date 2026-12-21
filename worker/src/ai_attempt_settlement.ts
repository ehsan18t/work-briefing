// Internal, control-side result journal. No endpoint, caller authentication, inference authorization, transport, or paid budgets.
// A job's assertion about sending, billing, or receipt application is never evidence. No timers/cleanup release an obligation.
import { type RuntimeAttemptFence, reserveRuntimeHold } from "./ai_control_store.ts";
import { type Db, DbError, type Stmt } from "./db.ts";

type Control = Pick<Db, "tx">;
type Billing = "not_charged" | "possibly_charged" | "charged";
export type RuntimeOutcome =
  | { kind: "accepted" | "blocked" | "uncertain" }
  | { kind: "invalid_key" | "safe_failure" | "quota" | "unavailable"; billing: Billing; retryAfterMs?: number };
type Normal = { kind: RuntimeOutcome["kind"] | "not_sent"; billing: Billing | null; delay: number | null };
type Disposition = "next" | "accepted" | "held" | "conflict";
const clock = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const max = Number.MAX_SAFE_INTEGER;
const from = "FROM ai_runtime_attempts a JOIN ai_runtime_attempt_evidence e ON e.attempt_id=a.attempt_id";
const exact = `(a.attempt_id,a.workspace_id,a.run_id,a.stage,a.unit_id,a.manifest_id,a.dispatch_generation,a.claim_generation,e.owner_id)
  =(?,?,?,?,?,?,?,?,?) AND e.billing='known_nonbillable'`;
const args = (f: RuntimeAttemptFence) =>
  [
    f.attemptId,
    f.workspaceId,
    f.runId,
    f.stage,
    f.unitId,
    f.manifestId,
    f.dispatchGeneration,
    f.claimGeneration,
    f.ownerId,
  ] as const;
const held = `EXISTS(SELECT 1 FROM ai_runtime_work_holds w WHERE (w.workspace_id,w.stage,w.unit_id,w.attempt_id)=
    (a.workspace_id,a.stage,a.unit_id,a.attempt_id))
  AND e.primary_keys_json=(SELECT json_group_array(json_array(kind,source_id,revision)) FROM
    (SELECT kind,source_id,revision FROM ai_runtime_source_holds h WHERE
    (h.workspace_id,h.attempt_id)=(a.workspace_id,a.attempt_id) ORDER BY kind,source_id,revision))`;
const release = (f: RuntimeAttemptFence): Stmt[] => [
  {
    sql: "DELETE FROM ai_runtime_source_holds WHERE workspace_id=? AND attempt_id=?",
    args: [f.workspaceId, f.attemptId],
  },
  {
    sql: "DELETE FROM ai_runtime_work_holds WHERE workspace_id=? AND stage=? AND unit_id=? AND attempt_id=?",
    args: [f.workspaceId, f.stage, f.unitId, f.attemptId],
  },
];

// The trusted, single-invocation Worker adapter supplies definitive, bounded classifications. Never record
// response text. Silence, unsupported billing, malformed evidence, and ambiguous results cannot release a hold.
function normalize(o: RuntimeOutcome): Normal {
  switch (o?.kind) {
    case "accepted":
    case "blocked":
    case "uncertain":
      return { kind: o.kind, billing: null, delay: null };
    case "invalid_key":
    case "safe_failure":
    case "quota":
    case "unavailable": {
      const delay = o.retryAfterMs;
      return {
        kind: o.kind,
        billing: o.billing === "not_charged" || o.billing === "charged" ? o.billing : "possibly_charged",
        delay:
          (o.kind === "quota" || o.kind === "unavailable") && delay !== undefined
            ? Number.isSafeInteger(delay) && delay >= 0
              ? delay
              : max
            : null,
      };
    }
    // Including a JSON object falsely claiming "not_sent".
    default:
      return { kind: "uncertain", billing: null, delay: null };
  }
}
function disposition(o: Normal): Disposition {
  if (o.kind === "accepted") return "accepted";
  return o.kind === "not_sent" || o.billing === "not_charged" ? "next" : "held";
}
async function persist(control: Control, f: RuntimeAttemptFence, o: Normal): Promise<Disposition> {
  const k = JSON.stringify([o.kind, o.billing, o.delay]);
  const next = disposition(o);
  const stmts: Stmt[] = [
    { sql: "UPDATE ai_runtime_attempt_evidence SET settlement_key=? WHERE attempt_id=?", args: [k, f.attemptId] },
    {
      sql: "UPDATE ai_runtime_attempts SET status=?,failure_billing=? WHERE attempt_id=?",
      args: [o.kind, o.billing, f.attemptId],
    },
  ];
  if (o.kind === "not_sent") {
    // Only the unconsumed process-local pre-invocation path can enter here; no TTL or refund for an error.
    stmts.push({
      sql: `UPDATE ai_runtime_grants SET used_attempts=used_attempts-1,
      reserved_tokens=reserved_tokens-(SELECT token_bound FROM ai_runtime_attempts WHERE attempt_id=?)
      WHERE (workspace_id,run_id)=(?,?)`,
      args: [f.attemptId, f.workspaceId, f.runId],
    });
  }
  if (o.kind === "invalid_key") {
    stmts.push({
      sql: `INSERT INTO ai_runtime_invalid_credentials(owner_id,connection_id,credential_revision)
      SELECT e.owner_id,a.connection_id,a.credential_revision ${from} WHERE a.attempt_id=?
      ON CONFLICT(owner_id,connection_id,credential_revision) DO NOTHING`,
      args: [f.attemptId],
    });
  }
  if (o.kind === "quota" || o.kind === "unavailable") {
    const quota = o.kind === "quota";
    const delay = quota ? (o.delay === null || o.delay === 0 ? max : o.delay) : Math.max(900000, o.delay ?? 0);
    const column = quota ? "quota_until_ms" : "cooldown_until_ms";
    const until = `min(${max},${clock}+?)`;
    stmts.push({
      sql: `INSERT INTO ai_runtime_route_blocks(owner_id,connection_id,cooldown_until_ms,quota_until_ms)
      SELECT e.owner_id,a.connection_id,${quota ? "0" : until},${quota ? until : "0"} ${from} WHERE a.attempt_id=?
      ${quota ? "" : "AND e.provider='gemini'"} ON CONFLICT(owner_id,connection_id)
      DO UPDATE SET ${column}=max(${column},excluded.${column})`,
      args: [delay, f.attemptId],
    });
  }
  if (next === "next") stmts.push(...release(f));
  const refund =
    o.kind === "not_sent"
      ? `AND EXISTS(SELECT 1 FROM ai_runtime_grants g WHERE
    (g.workspace_id,g.run_id)=(a.workspace_id,a.run_id) AND g.used_attempts>=1 AND g.reserved_tokens>=a.token_bound)`
      : "";
  try {
    await control.tx(stmts, {
      sql: `EXISTS(SELECT 1 ${from} WHERE ${exact} AND a.status='reserved'
        AND e.settlement_key IS NULL AND ${held} ${refund})`,
      args: args(f),
    });
    return next;
  } catch (err) {
    if (!(err instanceof DbError && err.guard)) throw err; // indeterminate commit; never select another route here
  }
  const [[seen] = []] = await control.tx(
    [{ sql: `SELECT e.settlement_key,a.status ${from} WHERE ${exact}`, args: args(f) }],
    undefined,
    "read",
  );
  return seen?.settlement_key === k &&
    (seen.status === o.kind || (o.kind === "accepted" && seen.status === "checkpointed"))
    ? next
    : "conflict";
}

/** Record a trusted adapter result. This can run after cancellation so a real send is never forgotten.
 * "next" reports accounting only; it is NOT permission to send. A fresh reservation must pass every gate. */
export function recordRuntimeOutcome(control: Control, fence: RuntimeAttemptFence, result: RuntimeOutcome) {
  return persist(control, structuredClone(fence), normalize(result));
}

/** Obtain a process-local option to abandon a new hold proven not sent. The owner must use markInvoked
 * before handing an attempt to transport. This is a lifecycle marker, NOT permission to begin a send.
 * A restart or a lost reservation response cannot reconstruct the option from an ID or stored evidence. */
export async function reserveLocalRuntimeHold(...params: Parameters<typeof reserveRuntimeHold>) {
  const reservation = await reserveRuntimeHold(...params);
  if (reservation.state !== "held") return reservation;
  const saved = Object.freeze({ ...reservation.fence });
  let phase: "new" | "invoked" | "abandoned" = "new";
  return {
    state: "held" as const,
    markInvoked(): RuntimeAttemptFence | null {
      if (phase !== "new") return null;
      phase = "invoked";
      return saved;
    },
    abandonBeforeInvocation(): Promise<Disposition> {
      if (phase === "invoked") return Promise.resolve("conflict");
      phase = "abandoned";
      return persist(params[0], saved, { kind: "not_sent", billing: null, delay: null });
    },
  };
}

/** Internal finalizer. The injected reader must pin the actual workspace, read a strongly-consistent
 * immutable application receipt by its lookup keys. Return all identity fields from that record
 * (never manufacture missing fields from the request). No hosted reader is installed here. */
export async function acknowledgeRuntimeReceipt(
  control: Control,
  fence: RuntimeAttemptFence,
  readApplied: (workspaceId: string, attemptId: string) => Promise<RuntimeAttemptFence | null>,
): Promise<"complete" | "held"> {
  const f = Object.freeze({ ...fence });
  const receipt = await readApplied(f.workspaceId, f.attemptId);
  if (!receipt) return "held";
  const observed = args(receipt);
  if (!args(f).every((x, i) => x === observed[i])) return "held";
  const key = JSON.stringify(["accepted", null, null]);
  try {
    await control.tx(
      [
        { sql: "UPDATE ai_runtime_attempts SET status='checkpointed' WHERE attempt_id=?", args: [f.attemptId] },
        ...release(f),
      ],
      {
        sql: `EXISTS(SELECT 1 ${from} WHERE ${exact} AND a.status='accepted' AND e.settlement_key=? AND ${held})`,
        args: [...args(f), key],
      },
    );
    return "complete";
  } catch (err) {
    if (!(err instanceof DbError && err.guard)) throw err;
  }
  const [[row] = []] = await control.tx(
    [
      {
        sql: `SELECT 1 AS done ${from} WHERE ${exact}
      AND a.status='checkpointed' AND e.settlement_key=?`,
        args: [...args(f), key],
      },
    ],
    undefined,
    "read",
  );
  return row?.done === 1 ? "complete" : "held";
}
