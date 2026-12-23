// Stage-local Workspace checkpoint, not a sender, key provisioner, HTTP endpoint, or entitlement.
// This cannot be enabled without a verified Control acceptance, durable apply permit and a trusted
// Worker-side validator. No job may provide a normalized result, signing key, receipt, or SQL.
import type { RuntimeAttemptFence } from "./ai_control_store.ts";
import { b64url, fromB64url, sha256 } from "./crypto.ts";
import type { Db, Row } from "./db.ts";

const recipe = "transcript.extract.legacy-yaml:v1";
const domain = "wb:hosted-transcript-checkpoint:v1";
const clock = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const enc = new TextEncoder();
const digest = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x) && x.length === 64;
const integer = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;
const text = (x: unknown, bound: number): x is string =>
  typeof x === "string" && x.length > 0 && x.length <= bound && x.isWellFormed() && enc.encode(x).length <= bound;
const label = (x: unknown, bound = 512): x is string =>
  text(x, bound) && x.trim() === x && !Array.from(x).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const tupleHash = (v: readonly unknown[]) => sha256(JSON.stringify(v));

export type AcceptedTranscriptAttempt = RuntimeAttemptFence & {
  stage: "transcript_extraction";
  mode: "transcripts_only";
  authorizationGeneration: number;
  sourceId: string;
  sourceRevision: string;
  planId: string;
  partBytes: number;
  settingsVersion: number;
  metadataRevision: string;
  releaseDigest: string;
  recipe: typeof recipe;
  messageSha256: string;
  replySha256: string;
};

const fields = [
  "ownerId",
  "workspaceId",
  "runId",
  "stage",
  "mode",
  "attemptId",
  "unitId",
  "manifestId",
  "authorizationGeneration",
  "dispatchGeneration",
  "claimGeneration",
  "sourceId",
  "sourceRevision",
  "planId",
  "partBytes",
  "settingsVersion",
  "metadataRevision",
  "releaseDigest",
  "recipe",
  "messageSha256",
  "replySha256",
] as const;
function identity(input: unknown): AcceptedTranscriptAttempt | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const o = input as Partial<AcceptedTranscriptAttempt>;
  if (
    o.stage !== "transcript_extraction" ||
    o.mode !== "transcripts_only" ||
    o.recipe !== recipe ||
    !label(o.ownerId) ||
    !label(o.workspaceId) ||
    !label(o.runId) ||
    !label(o.sourceId) ||
    !label(o.sourceRevision, 128) ||
    !label(o.attemptId, 2048) ||
    !label(o.manifestId, 2048) ||
    !integer(o.authorizationGeneration) ||
    !integer(o.dispatchGeneration) ||
    !integer(o.claimGeneration) ||
    !integer(o.settingsVersion) ||
    !integer(o.partBytes) ||
    o.partBytes > 8192 ||
    !digest(o.planId) ||
    !digest(o.unitId) ||
    !digest(o.messageSha256) ||
    !digest(o.replySha256) ||
    !digest(o.metadataRevision) ||
    typeof o.releaseDigest !== "string" ||
    !o.releaseDigest.startsWith("sha256:") ||
    !digest(o.releaseDigest.slice(7))
  )
    return null;
  return Object.fromEntries(fields.map((p) => [p, o[p]])) as AcceptedTranscriptAttempt;
}
type Workspace = Pick<Db, "tx" | "all">;
export interface TranscriptReceiptPorts {
  // Resolve server-side using trusted Control bindings. Must not accept any field from a job.
  // An accepted/previously checkpointed attempt remains readable after revocation for reconciliation.
  accepted(workspaceId: string, attemptId: string): Promise<AcceptedTranscriptAttempt | null>;
  workspace(ownerId: string, workspaceId: string): Promise<Workspace | null>;
  // Worker-private independent V3-equivalent validator using the actual raw source and exact accepted reply.
  // Returns only normalized stage-scoped YAML. A job's validation, workspace row or callback from HTTP
  // cannot supply this capability. With no verified validator installed, return null.
  validate(source: Readonly<{ sourceId: string; body: string; reply: string }>): Promise<string | null>;
  // Durable Control interlock. Grant only the EXACT still-active, approved accepted fence+scope with
  // current claim/mode. Serialize cancel/reconnect/supersession with the in-flight apply operation:
  // once granted the write may finish before cancellation is finalized. Must not relinquish a permit
  // on a timeout/uncertain commit before its deadline. A mere prior Control read is not this contract.
  // Workspace separately tests the same short deadline *inside* BEGIN IMMEDIATE. No cross-DB
  // atomicity is assumed. No implementation or permissive default is supplied here.
  withApplyPermit(
    a: Readonly<AcceptedTranscriptAttempt>,
    apply: (untilMs: number) => Promise<boolean>,
  ): Promise<boolean>;
  // Dedicated non-exportable HMAC keys (not credential encryption/session keys). Retain verified
  // read access to previous versions while receipts need reconciliation; unknown keys leave a hold.
  signingVersion: number;
  key(version: number): Promise<CryptoKey | null>;
}

const sourceWhere = `t.file_id=? AND t.status='pending_extraction' AND t.extracted_yaml IS NULL AND t.exported_batch_id IS NULL
  AND NOT EXISTS(SELECT 1 FROM sync_state WHERE key='transcript_parts:'||t.file_id)
  AND typeof(t.raw_markdown)='text' AND length(CAST(t.raw_markdown AS BLOB)) BETWEEN 1 AND 8192
  AND typeof(t.title)='text' AND length(CAST(t.title AS BLOB)) BETWEEN 1 AND 2048
  AND length(CAST(t.modified_time AS BLOB)) BETWEEN 1 AND 128
  AND typeof(s.data_json)='text' AND length(CAST(s.data_json AS BLOB)) BETWEEN 1 AND 524288`;
const sourceTables = "FROM transcripts t JOIN settings s ON s.id=1 WHERE ";
export async function sourceMatches(a: AcceptedTranscriptAttempt, r: Row | undefined) {
  if (
    !r ||
    r.version !== a.settingsVersion ||
    r.modified_time !== a.sourceRevision ||
    !text(r.title, 2048) ||
    !text(r.raw_markdown, 8192) ||
    !text(r.data_json, 524288) ||
    enc.encode(r.raw_markdown).length !== a.partBytes
  )
    return null;
  const [raw, title, settings] = await Promise.all([sha256(r.raw_markdown), sha256(r.title), sha256(r.data_json)]);
  const plan = await tupleHash([
    "wb-ai-work/v1",
    a.workspaceId,
    "transcript",
    a.sourceId,
    a.sourceRevision,
    recipe,
    raw,
  ]);
  const [unit, meta] = await Promise.all([
    tupleHash(["wb-ai-work/v1", plan, 0, 0, a.partBytes]),
    tupleHash(["wb-transcript-metadata/v1", a.workspaceId, a.sourceId, title, r.version, settings]),
  ]);
  return plan === a.planId && unit === a.unitId && meta === a.metadataRevision
    ? { body: r.raw_markdown, title: r.title, settings: r.data_json }
    : null;
}
function allowed(k: CryptoKey | null, usage: "sign" | "verify"): k is CryptoKey {
  if (k?.type !== "secret" || k.extractable || k.algorithm.name !== "HMAC" || !k.usages.includes(usage)) return false;
  const algo = k.algorithm as { hash?: { name?: string }; length?: number };
  return algo.hash?.name === "SHA-256" && algo.length === 256;
}
const signedBytes = (a: AcceptedTranscriptAttempt, h: string, v: number) =>
  enc.encode(JSON.stringify([domain, v, ...fields.map((p) => a[p]), h]));

// Private input to a downstream reviewed stage; no receipt MAC, raw reply, or runner input.
export type VerifiedTranscriptEffect = Readonly<{
  accepted: Readonly<AcceptedTranscriptAttempt>;
  normalized: string;
  outputDigest: string;
  receiptDigest: string;
}>;

export function transcriptReceiptStore(ports: TranscriptReceiptPorts) {
  async function lookup(w: string, id: string) {
    if (!label(w) || !label(id, 2048)) return null;
    const a = identity(await ports.accepted(w, id));
    if (!a || a.workspaceId !== w || a.attemptId !== id) return null;
    const db = await ports.workspace(a.ownerId, w);
    return db && { db, a: Object.freeze(a) };
  }

  async function readAppliedEffect(w: string, id: string): Promise<VerifiedTranscriptEffect | null> {
    const ctx = await lookup(w, id);
    if (!ctx) return null;
    const rows = await ctx.db.all(
      `SELECT r.unit_id,r.identity_json,r.effect_sha256,r.key_version,r.mac,e.normalized_yaml
      FROM ai_hosted_transcript_receipts r JOIN ai_hosted_transcript_effects e
      ON (e.workspace_id,e.unit_id,e.attempt_id)=(r.workspace_id,r.unit_id,r.attempt_id)
      WHERE r.workspace_id=? AND r.attempt_id=? AND length(CAST(r.identity_json AS BLOB)) BETWEEN 1 AND 16384
      AND length(CAST(e.normalized_yaml AS BLOB)) BETWEEN 1 AND 32768
      AND length(r.effect_sha256)=64 AND length(r.mac)=43 LIMIT 2`,
      [w, id],
    );
    const r = rows[0];
    if (
      rows.length !== 1 ||
      !r ||
      !integer(r.key_version) ||
      !text(r.normalized_yaml, 32768) ||
      !digest(r.effect_sha256) ||
      !text(r.identity_json, 16384) ||
      !text(r.mac, 43) ||
      !/^[A-Za-z0-9_-]{43}$/.test(r.mac)
    )
      return null;
    let actual: AcceptedTranscriptAttempt | null;
    try {
      actual = identity(JSON.parse(r.identity_json));
    } catch {
      return null;
    }
    if (
      !actual ||
      JSON.stringify(actual) !== r.identity_json ||
      r.unit_id !== actual.unitId ||
      !fields.every((p) => actual[p] === ctx.a[p]) ||
      (await sha256(r.normalized_yaml)) !== r.effect_sha256
    )
      return null;
    const key = await ports.key(r.key_version);
    const sig = fromB64url(r.mac);
    if (
      !allowed(key, "verify") ||
      b64url(sig) !== r.mac ||
      !(await crypto.subtle.verify("HMAC", key, sig, signedBytes(actual, r.effect_sha256, r.key_version)))
    )
      return null;
    return Object.freeze({
      accepted: Object.freeze(actual),
      normalized: r.normalized_yaml,
      outputDigest: r.effect_sha256,
      receiptDigest: await tupleHash([domain, r.identity_json, r.effect_sha256, r.key_version, r.mac]),
    });
  }

  async function readApplied(w: string, id: string): Promise<AcceptedTranscriptAttempt | null> {
    return (await readAppliedEffect(w, id))?.accepted ?? null;
  }

  async function commitAccepted(w: string, id: string, reply: string): Promise<"applied" | "held"> {
    if (!text(reply, 32768)) return "held";
    const ctx = await lookup(w, id);
    if (!ctx || (await sha256(reply)) !== ctx.a.replySha256) return "held";
    if (await readApplied(w, id)) return "applied"; // exact accepted checkpoint already exists; no write.
    const { db, a } = ctx;
    const rows = await db.all(
      `SELECT t.title,t.raw_markdown,t.modified_time,s.version,s.data_json ${sourceTables}${sourceWhere} LIMIT 2`,
      [a.sourceId],
    );
    const source = rows.length === 1 && (await sourceMatches(a, rows[0]));
    if (!source) return "held";
    const effect = await ports.validate(Object.freeze({ sourceId: a.sourceId, body: source.body, reply }));
    if (!text(effect, 32768) || !effect.trim()) return "held";
    const h = await sha256(effect),
      v = ports.signingVersion;
    if (!integer(v)) return "held";
    const key = await ports.key(v);
    if (!allowed(key, "sign")) return "held";
    const mac = b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, signedBytes(a, h, v))));
    const json = JSON.stringify(a);
    // The Control permit does not replace the protected workspace claim check under that
    // database's own write lock. Never authorize from either store alone.
    // No raw provider reply or signing material in the database. Never publish the MAC to a job.
    const committed = await ports.withApplyPermit(a, async (until) => {
      if (!integer(until)) return false;
      await db.tx(
        [
          {
            sql: "INSERT INTO ai_hosted_transcript_effects(workspace_id,unit_id,attempt_id,normalized_yaml) VALUES(?,?,?,?)",
            args: [w, a.unitId, id, effect],
          },
          { sql: "SELECT CASE WHEN changes()=1 THEN 1 ELSE abs(-9223372036854775808) END" },
          {
            sql: "INSERT INTO ai_hosted_transcript_receipts(workspace_id,unit_id,attempt_id,identity_json,effect_sha256,key_version,mac) VALUES(?,?,?,?,?,?,?)",
            args: [w, a.unitId, id, json, h, v, mac],
          },
          { sql: "SELECT CASE WHEN changes()=1 THEN 1 ELSE abs(-9223372036854775808) END" },
        ],
        {
          sql: `(?-${clock}) BETWEEN 1 AND 60000 AND EXISTS(SELECT 1 ${sourceTables}${sourceWhere}
        AND t.raw_markdown=? AND t.title=? AND t.modified_time=? AND s.version=? AND s.data_json=?)
        AND EXISTS(SELECT 1 FROM ai_hosted_workspace_slot a JOIN ai_hosted_workspace_enrollment e
          ON (e.singleton,e.owner_id,e.workspace_id)=(a.singleton,a.owner_id,a.workspace_id)
          WHERE a.singleton=1 AND (a.owner_id,a.workspace_id,a.run_id,a.mode,a.cancelled,a.dispatch_generation,a.claim_generation)
          =(?,?,?,?,0,?,?))
        AND NOT EXISTS(SELECT 1 FROM runs WHERE state IN ('queued','dispatched','running'))
        AND NOT EXISTS(SELECT 1 FROM ai_hosted_transcript_effects WHERE workspace_id=? AND (unit_id=? OR attempt_id=?))
        AND NOT EXISTS(SELECT 1 FROM ai_hosted_transcript_receipts WHERE workspace_id=? AND (unit_id=? OR attempt_id=?))`,
          args: [
            until,
            a.sourceId,
            source.body,
            source.title,
            a.sourceRevision,
            a.settingsVersion,
            source.settings,
            a.ownerId,
            a.workspaceId,
            a.runId,
            a.mode,
            a.dispatchGeneration,
            a.claimGeneration,
            w,
            a.unitId,
            id,
            w,
            a.unitId,
            id,
          ],
        },
      );
      return true;
    });
    // Local acknowledgment (even of the write) is not proof for release. A lost or uncertain write
    // returns no success here. Reconcile by readApplied, never regenerate a provider result.
    return committed && (await readApplied(w, id)) ? "applied" : "held";
  }
  return {
    commitAccepted: (w: string, id: string, reply: string) => commitAccepted(w, id, reply).catch(() => "held" as const),
    readApplied: (w: string, id: string) => readApplied(w, id).catch(() => null),
    readAppliedEffect: (w: string, id: string) => readAppliedEffect(w, id).catch(() => null),
  };
}
