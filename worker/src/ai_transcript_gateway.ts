// No default network or authority, no outer route or scheduler mount. Only Worker-owned render and
// per-RPC authenticate dependencies may be wired here; the job cannot supply a URL, messages,
// provider, key, policy, source attributes, authenticated actor or arbitrary request parameters.

import type { AiModelOption } from "../../shared/ai.ts";
import { type RuntimeOutcome, recordRuntimeOutcome } from "./ai_attempt_settlement.ts";
import type { GoogleSourceFence } from "./ai_hosted_google_fence.ts";
import type { PartRef } from "./ai_inputs.ts";
import { buildTranscriptProviderRequest, type ProviderReply, parseProviderReply } from "./ai_providers.ts";
import { eligibleRoutes, type RpcActor } from "./ai_runtime_cursor.ts";
import { aiCredentialPurpose } from "./ai_settings.ts";
import { open, sha256 } from "./crypto.ts";
import type { Db } from "./db.ts";

const RECIPE = "transcript.extract.legacy-yaml:v1" as const;
type Work = { stage: "transcript_extraction"; primary: PartRef; context: [] };
type Render = {
  google?: GoogleSourceFence;
  manifest: {
    ownerId: string;
    workspaceId: string;
    sourceId: string;
    recipe: typeof RECIPE;
    work: Work;
    settingsVersion: number;
    metadataRevision: string;
    messageSha256: string;
    requiredClasses: readonly string[];
  };
  messages: readonly { role: "user"; content: string }[];
};
type Accepted = {
  kind: "accepted";
  receipt: { workspace_id: string; app_run_id: string; claim_generation: number; attempt_id: string; work: Work };
  evidence: { alias: "s1"; part: PartRef }[];
  reply: string;
  proof: { recipe: typeof RECIPE; message_sha256: string; reply_sha256: string; settings_version: number };
};
type Result = Accepted | { kind: "held" | "pending" };
type Get = (url: string, init: RequestInit) => Promise<Response>;
type Deps = {
  db: Db;
  verify: () => Promise<RpcActor | null>;
  render: () => Promise<Render | null>;
  // Worker-only secret provider; must return only the exact configured encryption-key version.
  vault: (keyVersion: number) => string | null;
  fetcher: Get;
};
const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const bytes = (s: string) => new TextEncoder().encode(s).byteLength;
async function limited(res: Response, url: string): Promise<string | null> {
  if (
    res.redirected ||
    res.url !== url ||
    !res.body ||
    (res.status >= 300 && res.status < 400) ||
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(res.headers.get("content-type") ?? "")
  )
    return null;
  const reader = res.body.getReader(),
    decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let n = 0,
    text = "";
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      n += part.value.byteLength;
      if (n > 256 * 1024) {
        void reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(part.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}
// A definitive transport classification must not depend on which duplicate member a parser keeps.
// The complete bounded document must parse, then scan JSON tokens (including escaped key spellings).
function unambiguous(raw: string, status: number, provider: AiModelOption["provider"]): boolean {
  const obj: unknown = JSON.parse(raw);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const stack: (Set<string> | null)[] = [];
  for (const m of raw.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    const token = m[0];
    if (token === "{" || token === "[") {
      if (stack.length >= 64) return false;
      stack.push(token === "{" ? new Set<string>() : null);
    } else if (token === "}" || token === "]") stack.pop();
    else {
      const keys = stack.at(-1);
      if (!keys) continue;
      let n = m.index + token.length;
      while (" \t\r\n".includes(raw[n] ?? "!")) n++;
      if (raw[n] !== ":") continue;
      const key: string = JSON.parse(token);
      if (keys.has(key)) return false;
      keys.add(key);
    }
  }
  if (status === 200) return !Object.hasOwn(obj, "error");
  const err = (obj as { error?: Record<string, unknown> }).error;
  if (!err || Object.keys(obj).length !== 1 || typeof err !== "object" || Array.isArray(err)) return false;
  if (
    Object.keys(err).some((k) => !["status", "code", "message", "type", "param"].includes(k)) ||
    (err.message !== undefined && typeof err.message !== "string") ||
    (err.param != null && typeof err.param !== "string")
  )
    return false;
  // Only one of the documented, definite forms may advance. Unknown auxiliary fields, conflicting
  // statuses, provider-specific extensions, ambiguous gateway errors, etc. remain held.
  // The pinned Gemini compatibility endpoint can return the same canonical Google RPC error
  // envelope as generateContent. Choose by provider, not success-response protocol.
  if (provider === "gemini") {
    if (err.type != null || err.param != null || err.code !== status) return false;
    return (
      (status === 401 && err.status === "UNAUTHENTICATED") ||
      (status === 429 && err.status === "RESOURCE_EXHAUSTED") ||
      (status === 503 && err.status === "UNAVAILABLE") ||
      status === 403 ||
      status === 451
    );
  }
  if (err.status != null || (err.type != null && typeof err.type !== "string")) return false;
  return (
    (status === 401 &&
      err.code === "invalid_api_key" &&
      (err.type == null || ["invalid_request_error", "authentication_error"].includes(String(err.type)))) ||
    (status === 429 && err.code === "insufficient_quota" && (err.type == null || err.type === "insufficient_quota")) ||
    status === 403 ||
    status === 451
  );
}
function sameActor(a: RpcActor, other: RpcActor | null) {
  return (
    other !== null &&
    Number.isSafeInteger(other.expiresAt) &&
    other.expiresAt > Date.now() &&
    (
      [
        "ownerId",
        "workspaceId",
        "runId",
        "generation",
        "leaseHash",
        "repositoryId",
        "githubRunId",
        "githubAttempt",
        "releaseDigest",
      ] as const
    ).every((k) => a[k] === other[k])
  );
}
const hold = (): Result => ({ kind: "held" }),
  pending = (): Result => ({ kind: "pending" });
export async function executeHostedTranscript(deps: Deps): Promise<Result> {
  // A definitively rejected free route can advance only by another full verification, render and CAS.
  // Up to 64 approved routes; the DB also enforces the exact per-run token/attempt budget (max 16).
  for (let turn = 0; turn < 64; turn++) {
    let reserved = false;
    try {
      const actor = await deps.verify();
      if (!actor || !digest(actor.leaseHash) || !Number.isSafeInteger(actor.expiresAt) || Date.now() >= actor.expiresAt)
        return pending();
      const r = await deps.render();
      if (!r) return pending();
      const { manifest: m, messages } = structuredClone(r),
        work = m.work,
        p = work.primary;
      if (
        m.ownerId !== actor.ownerId ||
        m.workspaceId !== actor.workspaceId ||
        m.recipe !== RECIPE ||
        work.stage !== "transcript_extraction" ||
        work.context.length !== 0 ||
        p.source_kind !== "transcript" ||
        m.sourceId !== p.source_id ||
        p.ordinal !== 0 ||
        p.start_byte !== 0 ||
        !Number.isSafeInteger(p.end_byte) ||
        p.end_byte <= 0 ||
        p.end_byte > 8192 ||
        !digest(p.unit_id) ||
        !digest(p.plan_id) ||
        !digest(m.metadataRevision) ||
        !Number.isSafeInteger(m.settingsVersion) ||
        m.settingsVersion < 1 ||
        !Array.isArray(m.requiredClasses) ||
        new Set(m.requiredClasses).size !== m.requiredClasses.length ||
        !["transcripts", "identity", "project_vocabulary"].every((k) => m.requiredClasses.includes(k)) ||
        !m.requiredClasses.every((c) =>
          ["transcripts", "identity", "project_vocabulary", "mail", "chat", "calendar", "notes", "history"].includes(c),
        ) ||
        messages.length !== 1 ||
        messages[0]?.role !== "user" ||
        typeof messages[0]?.content !== "string" ||
        bytes(JSON.stringify(messages)) > 32768 ||
        m.messageSha256 !== (await sha256(JSON.stringify(messages)))
      )
        return pending();
      const query = {
        ...actor,
        sourceId: p.source_id,
        sourceRevision: p.source_revision,
        metadataRevision: m.metadataRevision,
        settingsVersion: m.settingsVersion,
        unitId: p.unit_id,
        planId: p.plan_id,
        endByte: p.end_byte,
        renderDigest: m.messageSha256,
        requiredClasses: m.requiredClasses,
        ...(r.google ? { google: r.google } : {}),
      };
      const candidates = await eligibleRoutes(deps.db, query);
      if (!candidates?.rows.length) {
        const prior = await deps.db.one(
          `SELECT 1 AS held WHERE EXISTS(SELECT 1 FROM ai_runtime_work_holds WHERE
      (workspace_id,stage,unit_id)=(?,'transcript_extraction',?)) OR EXISTS(SELECT 1 FROM ai_runtime_source_holds WHERE
      (workspace_id,kind,source_id,revision)=(?,'transcript',?,?)) OR EXISTS(SELECT 1 FROM ai_runtime_attempts WHERE
      (workspace_id,stage,unit_id,status)=(?,'transcript_extraction',?,'checkpointed'))`,
          [
            actor.workspaceId,
            p.unit_id,
            actor.workspaceId,
            p.source_id,
            p.source_revision,
            actor.workspaceId,
            p.unit_id,
          ],
        );
        return prior ? hold() : pending();
      }
      let advance = false;
      for (const c of candidates.rows) {
        const model = { provider: c.provider, protocol: c.protocol, model: c.model };
        const wire = buildTranscriptProviderRequest({ ...model, account_id: c.account }, RECIPE, messages, c.maxOutput);
        if (!wire || bytes(wire.body) > c.maxWireBytes) continue;
        const key = deps.vault(c.keyVersion);
        if (!key) return pending();
        const token = await open(
          key,
          aiCredentialPurpose(actor.ownerId, c.connection, c.credentialRevision, c.keyVersion),
          c.cipher,
        );
        if (!/^[!-~]{1,4096}$/.test(token)) return pending();
        const wait = Math.min(15000, c.until - Date.now());
        if (wait < 1) return pending();
        const signal = AbortSignal.timeout(wait),
          init: RequestInit = {
            method: wire.method,
            redirect: wire.redirect,
            signal,
            body: wire.body,
            headers: {
              "content-type": wire.contentType,
              ...(wire.auth === "bearer" ? { Authorization: `Bearer ${token}` } : { "x-goog-api-key": token }),
            },
          };
        // From this point even loss of the CAS response is a hold, not a license to change providers.
        reserved = true;
        const fence = await candidates.reserve(c);
        if (!fence) return hold();
        if (Date.now() >= c.until || signal.aborted) return hold(); // DB ack arrived late; no outbound. Conservatively retain hold.
        let classified: ProviderReply = { kind: "uncertain" };
        try {
          const res = await deps.fetcher(wire.url, init); // first and only operation after final local expiry check
          const text = await limited(res, wire.url);
          if (text !== null && unambiguous(text, res.status, model.provider)) {
            const now = Date.now();
            const reply = parseProviderReply(model, res.status, text, res.headers.get("retry-after") ?? undefined, now);
            // RESOURCE_EXHAUSTED alone cannot distinguish a rate limit from a monthly cap (or
            // establish a reset time). Only a trusted positive Retry-After admits a transient
            // cooldown. Without a usable delay, keep the hold and don't mark hard quota.
            if (model.provider === "gemini" && reply.kind === "quota") {
              const delay = reply.retryAfterMs;
              if (delay !== undefined && delay > 0 && delay < Number.MAX_SAFE_INTEGER - now)
                classified = { kind: "unavailable", retryAfterMs: delay };
            } else classified = reply;
          }
        } catch {
          /* Timeout, redirects, loss, malformed or oversized bodies are never a safe retry. */
        }
        if (classified.kind === "accepted" && bytes(classified.reply) <= 32768) {
          const replyHash = await sha256(classified.reply);
          await deps.db.tx(
            [
              {
                sql: "UPDATE ai_hosted_transcript_attempts SET reply_digest=? WHERE attempt_id=?",
                args: [replyHash, fence.attemptId],
              },
            ],
            {
              sql: `EXISTS(SELECT 1 FROM ai_hosted_transcript_attempts t JOIN ai_runtime_attempts a USING(attempt_id) WHERE
        t.attempt_id=? AND a.status='reserved' AND t.reply_digest IS NULL AND t.render_digest=?)`,
              args: [fence.attemptId, m.messageSha256],
            },
          );
          if (
            (await recordRuntimeOutcome(deps.db, fence, { kind: "accepted" })) !== "accepted" ||
            !sameActor(actor, await deps.verify()) ||
            Date.now() >= c.until
          )
            return hold();
          return {
            kind: "accepted",
            receipt: {
              workspace_id: actor.workspaceId,
              app_run_id: actor.runId,
              claim_generation: actor.generation,
              attempt_id: fence.attemptId,
              work,
            },
            evidence: [{ alias: "s1", part: p }],
            reply: classified.reply,
            proof: {
              recipe: RECIPE,
              message_sha256: m.messageSha256,
              reply_sha256: replyHash,
              settings_version: m.settingsVersion,
            },
          };
        }
        const result: RuntimeOutcome =
          classified.kind === "accepted"
            ? { kind: "uncertain" }
            : classified.kind === "invalid_key" || classified.kind === "quota" || classified.kind === "unavailable"
              ? { ...classified, billing: "not_charged" }
              : { kind: classified.kind };
        if ((await recordRuntimeOutcome(deps.db, fence, result)) !== "next") return hold();
        advance = true;
        break;
      }
      if (!advance) return pending();
    } catch {
      return reserved ? hold() : pending();
    }
  }
  return pending();
}
