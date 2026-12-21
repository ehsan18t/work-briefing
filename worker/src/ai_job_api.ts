/** Job-only AI API. Unmounted until all concrete authorities exist. No default credentials or network.
 * Authentication is mandatory on every endpoint; neither request_id nor a receipt ID establishes authority.
 * Keep keys, JWTs, leases, raw provider material and thrown errors out of logs and redacted responses.
 */
import {
  JOB_PATH,
  type JobBase,
  type JobClaimed,
  type JobCompleted,
  type JobExecute,
  type JobPart,
  type JobProof,
  type JobReceipt,
  type JobRun,
  type JobWait,
  type JobWork,
  TRANSCRIPT_RECIPE,
} from "../../shared/ai_job_wire.ts";
import type { GrantJobVerifier, VerifiedGrantJob } from "./ai_grants.ts";

export type ActiveJob = JobRun & {
  claim_generation: number;
  expires_at_ms: number;
  /** Recheck job-proof expiry, lease, route, data and budget at the atomic send boundary.
   * Deduplicate by durable work/attempt, not request_id. Completed requires a protected
   * receipt independently read with its executed proof, matching the currently scoped
   * render. Work ID alone does not pin the title or the settings. If proof is unavailable,
   * return held without sending again. */
  execute(work: JobWork, requestId: string): Promise<JobExecute>;
  /** Lookup only using verified workspace + attempt. Never generate or echo. Compare the
   * independently read protected receipt AND proof with the exact accepted attempt before
   * returning completed. A receipt without matching executed proof stays held. */
  reconcile(attemptId: string): Promise<JobCompleted | { kind: "held" }>;
};
export type JobApiPorts = {
  /** Trusted deployment HTTPS origin, never discovered from request headers. */
  origin: string;
  now(): number;
  /** Verifies OIDC job identity, audience and its independently approved immutable release. */
  verifier: GrantJobVerifier;
  /** Confirm Worker-owned dispatch, active claim, scope etc independently; never dispatch or infer here. */
  claim(job: VerifiedGrantJob, run: JobRun, requestId: string): Promise<(JobRun & JobClaimed) | JobWait>;
  /** Match the opaque capability AND freshly verified job to the same current control-side run/lease/authority. */
  open(job: VerifiedGrantJob, run: JobRun, generation: number, capability: string): Promise<ActiveJob | null>;
};
const requestMax = 16 * 1024;
const replyMax = 32 * 1024;
const leaseMax = 5 * 60_000;
const encoder = new TextEncoder();
const baseKeys = ["v", "request_id", "workspace_id", "app_run_id"];
const partKeys: (keyof JobPart)[] = [
  "source_kind",
  "source_id",
  "source_revision",
  "plan_id",
  "unit_id",
  "ordinal",
  "start_byte",
  "end_byte",
];

function exact(x: unknown, keys: readonly string[]): x is Record<string, unknown> {
  return (
    typeof x === "object" &&
    x !== null &&
    !Array.isArray(x) &&
    Object.keys(x).length === keys.length &&
    keys.every((k) => Object.hasOwn(x, k))
  );
}
const pos = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
const digest = (x: unknown): x is string => typeof x === "string" && x.length === 64 && /^[0-9a-f]+$/u.test(x);
const label = (x: unknown): x is string =>
  typeof x === "string" &&
  x.length > 0 &&
  x.length <= 512 &&
  x.trim() === x &&
  x.isWellFormed() &&
  Array.from(x).every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127);
const lease = (x: unknown): x is string =>
  typeof x === "string" && x.length >= 32 && x.length <= 256 && /^[A-Za-z0-9_-]+$/u.test(x);
const uuid = (x: unknown): x is string =>
  typeof x === "string" &&
  x.length === 36 &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(x);
function part(p: unknown): p is JobPart {
  return (
    exact(p, partKeys) &&
    p.source_kind === "transcript" &&
    label(p.source_id) &&
    label(p.source_revision) &&
    digest(p.plan_id) &&
    digest(p.unit_id) &&
    p.ordinal === 0 &&
    p.start_byte === 0 &&
    pos(p.end_byte) &&
    p.end_byte <= 8192
  );
}
function work(w: unknown): w is JobWork {
  return (
    exact(w, ["stage", "primary", "context"]) &&
    w.stage === "transcript_extraction" &&
    Array.isArray(w.context) &&
    !w.context.length &&
    part(w.primary)
  );
}
function eq(x: JobPart, y: JobPart) {
  return partKeys.every((k) => x[k] === y[k]);
}
function receipt(r: unknown): r is JobReceipt {
  return (
    exact(r, ["workspace_id", "app_run_id", "claim_generation", "attempt_id", "work"]) &&
    label(r.workspace_id) &&
    label(r.app_run_id) &&
    label(r.attempt_id) &&
    pos(r.claim_generation) &&
    work(r.work)
  );
}
function renderProof(p: unknown): p is JobProof {
  return (
    exact(p, ["recipe", "message_sha256", "settings_version", "reply_sha256"]) &&
    p.recipe === TRANSCRIPT_RECIPE &&
    digest(p.message_sha256) &&
    pos(p.settings_version) &&
    digest(p.reply_sha256)
  );
}
function completed(r: unknown): r is JobCompleted {
  return exact(r, ["kind", "receipt", "proof"]) && r.kind === "completed" && receipt(r.receipt) && renderProof(r.proof);
}
function wait(r: unknown): r is JobWait {
  return exact(r, ["kind"]) && (r.kind === "pending" || r.kind === "held");
}

class Bad extends Error {
  readonly status: number;
  constructor(status: number) {
    super("invalid");
    this.status = status;
  }
}
const bad = (status = 400): never => {
  throw new Bad(status);
};
function json(value: unknown, status = 200) {
  const text = JSON.stringify(value);
  if (encoder.encode(text).length > 256 * 1024) bad(500);
  return new Response(text, {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** JSON.parse enforces syntax first. Walk just the string and container tokens of that valid JSON to
 * reject repeated (including escape-equivalent) member names. Nesting and overall size are bounded. */
function uniqueJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const stack: (Set<string> | null)[] = [];
  for (const m of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}[\]]/gu)) {
    const t = m[0];
    if (t === "{" || t === "[") {
      if (stack.length >= 8) bad();
      stack.push(t === "{" ? new Set() : null);
    } else if (t === "}" || t === "]") stack.pop();
    else if (stack.at(-1) && /^\s*:/u.test(text.slice(m.index + t.length))) {
      const key: string = JSON.parse(t);
      const seen = stack.at(-1);
      if (seen?.has(key)) bad();
      seen?.add(key);
    }
  }
  return value;
}
async function input(req: Request): Promise<unknown> {
  if (
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(req.headers.get("Content-Type") ?? "") ||
    req.headers.has("Content-Encoding")
  )
    bad(415);
  const size = req.headers.get("Content-Length");
  if (size !== null && (!/^\d+$/u.test(size) || Number(size) > requestMax)) bad(413);
  const reader = req.body?.getReader();
  if (!reader) return bad();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let used = 0,
    text = "";
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      used += r.value.byteLength;
      if (used > requestMax) bad(413);
      text += decoder.decode(r.value, { stream: true });
    }
    if (size !== null && used !== Number(size)) bad();
    text += decoder.decode();
    return uniqueJson(text);
  } catch (e) {
    void reader.cancel().catch(() => {});
    if (e instanceof Bad) throw e;
    return bad();
  } finally {
    reader.releaseLock();
  }
}

function current(end: number, now: number) {
  return pos(now) && pos(end) && end > now && end - now <= leaseMax;
}
function sameRun(r: JobRun, b: JobRun) {
  return r.workspace_id === b.workspace_id && r.app_run_id === b.app_run_id;
}
async function result(r: unknown, w: JobWork, b: JobBase, gen: number): Promise<JobExecute> {
  if (wait(r)) return r;
  if (r && typeof r === "object" && "kind" in r && r.kind === "completed") {
    // Historical completion carries the independently persisted execution proof.
    // There is no safe unproven completion or replay when that proof is missing.
    if (!completed(r) || r.receipt.workspace_id !== b.workspace_id || !eq(r.receipt.work.primary, w.primary))
      return { kind: "held" };
    return { kind: "completed", receipt: r.receipt, proof: r.proof };
  }
  if (
    !exact(r, ["kind", "receipt", "evidence", "reply", "proof"]) ||
    r.kind !== "accepted" ||
    !receipt(r.receipt) ||
    !sameRun(r.receipt, b) ||
    r.receipt.claim_generation !== gen ||
    !eq(r.receipt.work.primary, w.primary) ||
    !Array.isArray(r.evidence) ||
    r.evidence.length !== 1 ||
    !exact(r.evidence[0], ["alias", "part"]) ||
    r.evidence[0].alias !== "s1" ||
    !part(r.evidence[0].part) ||
    !eq(r.evidence[0].part, w.primary) ||
    typeof r.reply !== "string" ||
    !r.reply.length ||
    r.reply.length > replyMax ||
    !r.reply.isWellFormed() ||
    !renderProof(r.proof)
  )
    return bad(502);
  const bytes = encoder.encode(r.reply);
  if (bytes.length > replyMax) return bad(502);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
  if (hash !== r.proof.reply_sha256) return bad(502);
  return {
    kind: "accepted",
    receipt: r.receipt,
    evidence: [{ alias: "s1", part: r.evidence[0].part }],
    reply: r.reply,
    proof: {
      recipe: TRANSCRIPT_RECIPE,
      message_sha256: r.proof.message_sha256,
      settings_version: r.proof.settings_version,
      reply_sha256: hash,
    },
  };
}

/** Unwired entry point. Mount only at its exact canonical origin after checking all concrete ports. */
export async function handleAiJob(req: Request, ports: JobApiPorts): Promise<Response> {
  try {
    const u = new URL(req.url);
    if (u.protocol !== "https:" || u.origin !== ports.origin || req.url !== u.origin + u.pathname) return bad(404);
    const op = Object.entries(JOB_PATH).find(([, p]) => p === u.pathname)?.[0];
    if (!op) return bad(404);
    if (req.method !== "POST") return bad(405);
    if (req.headers.has("Cookie") || req.headers.has("Origin")) return bad(403);
    const bearer = req.headers.get("Authorization") ?? "",
      opaque = req.headers.get("X-Briefing-AI-Lease");
    if (
      bearer.length > 7 + 16 * 1024 ||
      !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(bearer) ||
      (op === "claim" ? opaque !== null : !lease(opaque))
    )
      return bad(401);
    const b = await input(req);
    const keys =
      op === "claim" ? baseKeys : [...baseKeys, "claim_generation", op === "execute" ? "work" : "attempt_id"];
    if (
      !exact(b, keys) ||
      b.v !== 1 ||
      !uuid(b.request_id) ||
      !label(b.workspace_id) ||
      !label(b.app_run_id) ||
      (op !== "claim" && !pos(b.claim_generation)) ||
      (op === "execute" && !work(b.work)) ||
      (op === "reconcile" && !label(b.attempt_id))
    )
      return bad();
    const base: JobBase = { v: 1, request_id: b.request_id, workspace_id: b.workspace_id, app_run_id: b.app_run_id };
    const run = { workspace_id: base.workspace_id, app_run_id: base.app_run_id };
    const verified = await ports.verifier.verify(bearer.slice(7));
    const now = ports.now();
    if (
      verified?.issuer !== "https://token.actions.githubusercontent.com" ||
      verified.audience !== `${ports.origin}/ai/runner` ||
      verified.event !== "workflow_dispatch" ||
      !pos(verified.expiresAt) ||
      !pos(now) ||
      verified.expiresAt <= now
    )
      return bad(403);
    if (op === "claim") {
      const c = await ports.claim(verified, run, base.request_id);
      if (wait(c)) return json({ ...base, kind: c.kind });
      if (
        !exact(c, ["kind", "workspace_id", "app_run_id", "claim_generation", "expires_at_ms", "lease_token"]) ||
        !sameRun(c, run) ||
        c.kind !== "claimed" ||
        !pos(c.claim_generation) ||
        !current(c.expires_at_ms, ports.now()) ||
        c.expires_at_ms > verified.expiresAt ||
        !lease(c.lease_token)
      )
        return bad(403);
      return json({
        ...base,
        kind: c.kind,
        claim_generation: c.claim_generation,
        expires_at_ms: c.expires_at_ms,
        lease_token: c.lease_token,
      });
    }
    const g = b.claim_generation;
    if (!pos(g) || !opaque) return bad();
    const active = await ports.open(verified, run, g, opaque);
    if (
      !active ||
      !sameRun(active, run) ||
      active.claim_generation !== g ||
      !current(active.expires_at_ms, ports.now()) ||
      verified.expiresAt <= ports.now()
    )
      return bad(403);
    if (op === "execute" && work(b.work)) {
      const r = await result(await active.execute(b.work, base.request_id), b.work, base, g);
      if (!current(Math.min(active.expires_at_ms, verified.expiresAt), ports.now()))
        return json({ ...base, kind: "held" });
      return json({ ...base, ...r });
    }
    if (op === "reconcile" && label(b.attempt_id)) {
      const r = await active.reconcile(b.attempt_id);
      if (
        !completed(r) ||
        !sameRun(r.receipt, run) ||
        r.receipt.claim_generation !== g ||
        r.receipt.attempt_id !== b.attempt_id ||
        !current(Math.min(active.expires_at_ms, verified.expiresAt), ports.now())
      )
        return json({ ...base, kind: "held" });
      return json({ ...base, kind: "completed", receipt: r.receipt, proof: r.proof });
    }
    return bad();
  } catch (e) {
    return json({ error: "unavailable" }, e instanceof Bad ? e.status : 500);
  }
}
