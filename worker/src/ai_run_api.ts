import type { HostedRunnerStatus } from "../../shared/ai_hosted_run_api.ts";
import { TRANSCRIPT_RECIPE } from "../../shared/ai_job_wire.ts";
import { handleAiConsent } from "./ai_consent_api.ts";
import { handleAiJob } from "./ai_job_api.ts";
import {
  disabled,
  type HostedRecovery,
  type HostedRuntime,
  isHostedEnrolled,
  notFound,
  stage,
  uuid,
} from "./ai_runtime.ts";
import type { Db } from "./db.ts";
import { HttpError, json } from "./http.ts";
import type { User } from "./users.ts";

export const HOSTED_JOB = "/api/job/ai/v1/";
export const hostedOwnerPath = (p: string) =>
  p === "/api/runs/with-ai" ||
  p.startsWith("/api/runs/with-ai/") ||
  ["/api/ai/runner/status", "/api/ai/transcripts", "/api/ai/preview", "/api/ai/consents"].includes(p);
const offStatus = (enrolled: boolean): HostedRunnerStatus => ({
  v: 1,
  stage,
  runtime: "off",
  enrolled,
  reason: "runtime_off",
  repository: null,
  release_tag: null,
  release_sha: null,
});
const invalid = () => new HttpError(400, "invalid_ai_request", "Invalid AI request.");
async function small(req: Request, n: number) {
  if (
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
      req.headers.get("Content-Type")?.trim() ?? "",
    ) ||
    req.headers.has("content-encoding")
  )
    throw invalid();
  const r = req.body?.getReader();
  if (!r) throw invalid();
  const buf = new Uint8Array(n);
  let len = 0;
  try {
    for (;;) {
      const { value, done } = await r.read();
      if (done) break;
      if (len + value.length > n) {
        void r.cancel().catch(() => {});
        throw invalid();
      }
      buf.set(value, len);
      len += value.length;
    }
  } finally {
    r.releaseLock();
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, len));
  } catch {
    throw invalid();
  }
}
// Flat scalar DTO, no escaped field names, duplicate keys, nested structure or unknown grammar.
async function simple(req: Request, keys: readonly string[]) {
  const raw = await small(req, 1024);
  if (!/^\s*\{[\s0-9A-Za-z_":,-]*\}\s*$/u.test(raw)) throw invalid();
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  const matches = Array.from(raw.matchAll(/"([a-z_]+)"\s*:/g), (m) => m[1]);
  if (
    Object.keys(obj).length !== keys.length ||
    matches.length !== keys.length ||
    !keys.every((k) => matches.includes(k))
  )
    throw invalid();
  return obj;
}
const label = (s: unknown) =>
  typeof s === "string" &&
  s.trim() === s &&
  s.length > 0 &&
  s.length <= 512 &&
  s.isWellFormed() &&
  !Array.from(s).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const hash = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/u.test(s);
const token = (req: Request) => req.headers.get("Authorization") ?? "";
export async function handleHostedJob(req: Request, runtime: HostedRuntime | null) {
  if (!runtime) throw notFound();
  const u = new URL(req.url);
  if (u.pathname !== `${HOSTED_JOB}prepare`) return handleAiJob(req, runtime.job);
  if (
    u.protocol !== "https:" ||
    u.origin !== runtime.job.origin ||
    req.url !== runtime.job.origin + u.pathname ||
    req.method !== "POST"
  )
    throw notFound();
  if (
    req.headers.has("Cookie") ||
    req.headers.has("Origin") ||
    req.headers.has("X-Briefing-AI-Lease") ||
    token(req).length > 16391 ||
    !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(token(req))
  )
    throw new HttpError(403, "bad_job", "Job refused.");
  const body = await simple(req, ["v", "request_id", "app_run_id"]);
  if (body.v !== 1 || !uuid(body.request_id) || !uuid(body.app_run_id)) throw invalid();
  const base = { v: 1, request_id: body.request_id, app_run_id: body.app_run_id };
  const job = await runtime.job.verifier.verify(token(req).slice(7));
  if (
    job?.issuer !== "https://token.actions.githubusercontent.com" ||
    job.audience !== `${runtime.job.origin}/ai/runner` ||
    job.event !== "workflow_dispatch" ||
    !Number.isSafeInteger(job.expiresAt) ||
    job.expiresAt <= runtime.job.now()
  )
    throw new HttpError(403, "bad_job", "Job refused.");
  const facts = await runtime.prepare(job, body.app_run_id);
  const w = facts?.work,
    p = w?.primary;
  if (
    !facts ||
    !label(facts.workspace_id) ||
    facts.recipe !== TRANSCRIPT_RECIPE ||
    !hash(facts.message_sha256) ||
    !Number.isSafeInteger(facts.settings_version) ||
    facts.settings_version < 1 ||
    w?.stage !== stage ||
    !Array.isArray(w.context) ||
    w.context.length ||
    p?.source_kind !== "transcript" ||
    !label(p.source_id) ||
    !label(p.source_revision) ||
    !hash(p.plan_id) ||
    !hash(p.unit_id) ||
    p.ordinal !== 0 ||
    p.start_byte !== 0 ||
    !Number.isSafeInteger(p.end_byte) ||
    p.end_byte < 1 ||
    p.end_byte > 8192 ||
    job.expiresAt <= runtime.job.now()
  )
    return json({ ...base, kind: "held" });
  return json({
    ...base,
    kind: "prepared",
    workspace_id: facts.workspace_id,
    recipe: facts.recipe,
    message_sha256: facts.message_sha256,
    settings_version: facts.settings_version,
    work: {
      stage,
      context: [],
      primary: {
        source_kind: "transcript",
        source_id: p.source_id,
        source_revision: p.source_revision,
        plan_id: p.plan_id,
        unit_id: p.unit_id,
        ordinal: 0,
        start_byte: 0,
        end_byte: p.end_byte,
      },
    },
  });
}
export async function handleHostedOwner(
  req: Request,
  user: User,
  ws: Db,
  runtime: HostedRuntime | null,
  fallback: HostedRecovery | null = null,
  canVerifyTranscript?: () => Promise<boolean>,
) {
  const u = new URL(req.url),
    path = u.pathname;
  if (req.url !== u.origin + path || !hostedOwnerPath(path)) throw notFound();
  if (
    (req.headers.has("origin") && req.headers.get("origin") !== u.origin) ||
    (req.method !== "GET" && req.headers.get("X-Requested-With") !== "briefing")
  )
    throw new HttpError(403, "csrf", "Same-origin request required.");
  if (req.headers.has("Authorization")) throw new HttpError(403, "invalid_auth", "Use your signed-in session.");
  const p = runtime ? await runtime.owner(user.id) : null;
  if (p && (p.ownerId !== user.id || !label(p.workspaceId))) throw notFound();
  const installed = !!runtime && !!p && (await isHostedEnrolled(ws, user.id, p.workspaceId));
  // A mismatched or rotated factory must not claim an enrolled workspace is legacy.
  const enrolled = installed || (await isHostedEnrolled(ws, user.id));
  if (path === "/api/ai/runner/status" && req.method === "GET") {
    // This capability can bootstrap an empty source catalog. It grants no claim,
    // route, OAuth scope or execution, and is absent for uncertain/old deployments.
    const source = enrolled && (await canVerifyTranscript?.()) ? { transcript_verification: true } : {};
    if (!runtime || !p || !installed) return json({ ...offStatus(enrolled), ...source });
    const status = await runtime.status(p);
    if (!consistentStatus(status, enrolled))
      return json({ ...offStatus(enrolled), runtime: "paused", reason: "unverified", ...source });
    return json({
      v: 1,
      stage,
      enrolled,
      runtime: status.runtime,
      reason: status.reason,
      repository: status.repository,
      release_tag: status.release_tag,
      release_sha: status.release_sha,
      ...source,
    });
  }
  const resultId = /^\/api\/runs\/with-ai\/(latest-completed|[a-f0-9-]{36})\/result$/.exec(path)?.[1];
  if (resultId) {
    if (
      req.method !== "GET" ||
      !installed ||
      !p ||
      !runtime?.result ||
      !(resultId === "latest-completed" || uuid(resultId))
    )
      throw notFound();
    const result = await runtime.result(p, resultId === "latest-completed" ? null : resultId);
    if (!result || !uuid(result.run_id) || (resultId !== "latest-completed" && result.run_id !== resultId))
      throw notFound();
    return json(result);
  }
  const consent = /^\/api\/runs\/with-ai\/by-consent\/([a-f0-9-]{36})$/.exec(path)?.[1];
  const pendingConsent = /^\/api\/runs\/with-ai\/pending-start\/by-consent\/([a-f0-9-]{36})$/.exec(path)?.[1];
  const abandon = /^\/api\/runs\/with-ai\/pending-start\/([a-f0-9-]{36})\/cancel$/.exec(path)?.[1];
  const match = /^\/api\/runs\/with-ai\/([a-f0-9-]{36})(\/cancel)?$/.exec(path);
  const getCurrent = req.method === "GET" && (path === "/api/runs/with-ai/current" || uuid(consent));
  const getPending = req.method === "GET" && (path === "/api/runs/with-ai/pending-start" || uuid(pendingConsent));
  const clearPending = req.method === "POST" && uuid(abandon);
  if (getCurrent || getPending || clearPending || (match && uuid(match[1]))) {
    // A factory belongs to its pinned tenant only. Other enrolled signed-in owners may
    // recover via the independent no-send Control store; they never use that factory's ports.
    const recovery = installed ? runtime : fallback;
    const owner = installed ? p : await recovery?.owner(user.id);
    if (
      !recovery ||
      !owner ||
      owner.ownerId !== user.id ||
      !label(owner.workspaceId) ||
      !(await isHostedEnrolled(ws, user.id, owner.workspaceId))
    )
      throw notFound();
    if (getCurrent) {
      const r = consent ? await recovery.byConsent(owner, consent, ws) : await recovery.current(owner, ws);
      return json({ run: r ? { id: r.id, stage: r.stage, state: r.state } : null });
    }
    if (getPending) return json({ pending_start_id: await recovery.pendingStart(owner, ws, pendingConsent) });
    if (clearPending) {
      const result = await recovery.clearPendingStart(owner, ws, abandon);
      if (!result) throw notFound();
      const r = result.run;
      return json({ cleared: result.cleared, run: r ? { id: r.id, state: r.state, stage } : null });
    }
    const id = match?.[1];
    if (!uuid(id)) throw notFound();
    const r =
      match?.[2] && req.method === "POST"
        ? await recovery.cancel(owner, ws, id)
        : !match?.[2] && req.method === "GET"
          ? await recovery.read(owner, id, ws)
          : null;
    if (!r || r.id !== id || r.stage !== stage) throw notFound();
    return json({ run: { id: r.id, state: r.state, stage } });
  }
  if (!runtime || !p || !installed) throw disabled();
  const status = await runtime.status(p);
  if (!consistentStatus(status, enrolled) || status.runtime !== "ready") throw disabled();
  if (path === "/api/ai/transcripts" && req.method === "GET") {
    const list = await runtime.catalog(p);
    if (
      list.sources.length > 200 ||
      list.presets.length > 200 ||
      !list.sources.every((s) => label(s.id) && label(s.label)) ||
      !list.presets.every((r) => uuid(r.id) && label(r.name))
    )
      throw disabled();
    const bound = list.bound_preset_id;
    return json({
      sources: list.sources.map((s) => ({ id: s.id, label: s.label })),
      presets: list.presets.map((r) => ({ id: r.id, name: r.name })),
      bound_preset_id: uuid(bound) && list.presets.some((r) => r.id === bound) ? bound : null,
    });
  }
  if (path === "/api/ai/preview" || path === "/api/ai/consents")
    return handleAiConsent(req, { ...p, email: user.email }, runtime.consent);
  if (path === "/api/runs/with-ai" && req.method === "POST") {
    const { consent_id: id } = await simple(req, ["consent_id"]);
    if (!uuid(id)) throw invalid();
    const receipt = await runtime.start(p, ws, id);
    return json(
      { run: { id: receipt.run.id, state: receipt.run.state, stage }, created: receipt.created },
      receipt.created ? 201 : 200,
    );
  }
  throw notFound();
}
function consistentStatus(s: HostedRunnerStatus, enrolled: boolean) {
  return (
    s.v === 1 &&
    s.stage === stage &&
    s.enrolled === enrolled &&
    ((s.runtime === "off" && s.reason === "runtime_off") ||
      (s.runtime === "paused" && (s.reason === "runner_update" || s.reason === "unverified")) ||
      (s.runtime === "ready" &&
        s.reason === "ready" &&
        enrolled &&
        typeof s.repository === "string" &&
        /^[\w.-]+\/[\w.-]+$/.test(s.repository) &&
        typeof s.release_tag === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(s.release_tag) &&
        typeof s.release_sha === "string" &&
        /^[0-9a-f]{40}$/.test(s.release_sha)))
  );
}
