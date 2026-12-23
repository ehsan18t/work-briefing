// Dedicated hosted installation, NOT an Env flag, browser option or ambient credential.
// Operator enrollment is per immutable origin/release/tenant; the default Worker has no
// enrollment reader. No secrets are copied into jobs, previews, run views or durable receipts.
import type { HostedRunnerStatus } from "../../shared/ai_hosted_run_api.ts";
import { type JobCompleted, type JobWork, TRANSCRIPT_RECIPE } from "../../shared/ai_job_wire.ts";
import { type DispatchRelease, dispatchHostedAi, validHostedRelease } from "./ai_dispatch.ts";
import { HostedGrants } from "./ai_grant_store.ts";
import { hostedApply, outstandingHostedSources, readAccepted } from "./ai_hosted_apply.ts";
import type { GoogleSourceFence } from "./ai_hosted_google_fence.ts";
import { dbNow, installSnapshot, queueHostedRun } from "./ai_hosted_runs.ts";
import { hostedJobContext } from "./ai_job_context.ts";
import { type GithubJobTrust, githubGrantVerifier } from "./ai_oidc.ts";
import { ConsentStore, type PreviewProof } from "./ai_preview.ts";
import { hostedReleaseAttestor } from "./ai_release_attestation.ts";
import {
  controlOperations,
  coordinateHostedRuns,
  type HostedRuntime,
  isHostedEnrolled,
  type Owner,
  stage,
} from "./ai_runtime.ts";
import type { RpcActor } from "./ai_runtime_cursor.ts";
import type { CurrentSourceMaterial } from "./ai_source_publication.ts";
import { TranscriptAuthorityStore } from "./ai_transcript_authority.ts";
import { executeHostedTranscript } from "./ai_transcript_gateway.ts";
import {
  type AcceptedTranscriptAttempt,
  type TranscriptReceiptPorts,
  transcriptReceiptStore,
} from "./ai_transcript_receipts.ts";
import { renderFrozenHostedTranscript, type TranscriptAuthority } from "./ai_transcript_render.ts";
import { readTranscriptResult } from "./ai_transcript_result.ts";
import { validateHostedTranscript } from "./ai_transcript_validate.ts";
import { sha256 } from "./crypto.ts";
import type { Db } from "./db.ts";

type ReleaseIdentity = Parameters<Parameters<typeof hostedReleaseAttestor>[0]>[0];
type Attested = NonNullable<Awaited<ReturnType<Parameters<typeof hostedReleaseAttestor>[0]>>>;
type SourcePorts = ConstructorParameters<typeof TranscriptAuthorityStore>[1];
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
export type HostedInstallation = {
  enrollment: "hosted-transcript-v1";
  origin: string;
  principal: Owner;
  control: Db;
  installationGeneration: number;
  release: DispatchRelease;
  githubOwnerId: string;
  subject: string;
  // All capabilities come from ONE trusted installation. No public routes create or edit them.
  workspace(p: Owner): Promise<(Owner & { db: Db }) | null>;
  source: Omit<SourcePorts, "workspace">;
  currentSource: (facts: Readonly<CurrentSourceMaterial>) => Promise<boolean>;
  // Local deployment-approved snapshot/readers (no additional I/O per key/label lookup).
  subrequestLimit: number;
  githubToken(p: Owner, release: DispatchRelease): Promise<string | null>;
  keySnapshot: GithubJobTrust["keySnapshot"];
  github: Fetcher;
  provider: Fetcher;
  credentialKeyVersion: number;
  credentialKey: (version: number) => string | null;
  signingVersion: number;
  signingKey: TranscriptReceiptPorts["key"];
  // Independently approved account-specific labels, not inferred from a model name/preset.
  terms(
    p: Owner,
    route: string,
    approvalRevision: number,
  ): Promise<{ poolLabel: string; upstreamLabel: string } | null>;
};
const same = (p: Owner, q: Owner) => p.ownerId === q.ownerId && p.workspaceId === q.workspaceId;
const n = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const held = () => ({ kind: "held" as const });
function completed(a: AcceptedTranscriptAttempt): JobCompleted {
  return {
    kind: "completed",
    receipt: {
      workspace_id: a.workspaceId,
      app_run_id: a.runId,
      claim_generation: a.claimGeneration,
      attempt_id: a.attemptId,
      work: {
        stage,
        context: [],
        primary: {
          source_kind: "transcript",
          source_id: a.sourceId,
          source_revision: a.sourceRevision,
          plan_id: a.planId,
          unit_id: a.unitId,
          ordinal: 0,
          start_byte: 0,
          end_byte: a.partBytes,
        },
      },
    },
    proof: {
      recipe: a.recipe,
      message_sha256: a.messageSha256,
      settings_version: a.settingsVersion,
      reply_sha256: a.replySha256,
    },
  };
}
// Match the renderer's immutable plan identity; changing provider, settings, title,
// or GitHub release cannot cause the same already-extracted raw source to be resent.
const planId = (p: Owner, sourceId: string, revision: string, bodySha: string) =>
  sha256(
    JSON.stringify(["wb-ai-work/v1", p.workspaceId, "transcript", sourceId, revision, TRANSCRIPT_RECIPE, bodySha]),
  );
// Only the Control checkpoint plus signed receipt's durable proven state counts. Workspace
// rows alone have no say in discoverability. A cancelled run may nonetheless have committed.
const completedPlans = `SELECT t.source_id,t.source_revision,t.plan_id,ap.source_body_sha FROM ai_hosted_transcript_attempts t
 JOIN ai_runtime_attempts a USING(attempt_id) JOIN ai_hosted_apply_permits ap ON (ap.attempt_id,ap.run_id)=(a.attempt_id,a.run_id) JOIN ai_hosted_intents i ON (i.run_id,i.workspace_id)=(a.run_id,a.workspace_id)
 WHERE (i.owner_id,i.workspace_id)=(?,?) AND a.stage='transcript_extraction' AND a.status='checkpointed' AND ap.state='proved'`;
const approvedFuture = `SELECT n.generation,n.valid_until_ms FROM ai_hosted_installations n JOIN ai_runtime_workspaces w USING(workspace_id)
 WHERE (w.owner_id,w.workspace_id)=(?,?) AND w.enabled=1 AND (n.repo,n.repository_id,n.release_id,n.tag,n.commit_sha,n.release_digest,n.audience)=(?,?,?,?,?,?,?) AND n.max_attempts<=? AND n.generation=? AND n.valid_until_ms>${dbNow}`;
export function createHostedRuntime(input: HostedInstallation | null | undefined): HostedRuntime | null {
  if (input?.enrollment !== "hosted-transcript-v1") return null;
  const c = Object.freeze({
    ...input,
    source: Object.freeze({ ...input.source }),
    principal: Object.freeze({ ...input.principal }),
    release: Object.freeze({ ...input.release }),
  });
  const { control: db, principal: owner, release: r, origin } = c;
  try {
    if (
      !owner.ownerId ||
      !owner.workspaceId ||
      !validHostedRelease(r) ||
      !/^\d{1,16}$/.test(c.githubOwnerId) ||
      origin !== "https://work-briefing.ahsan-khan.workers.dev" ||
      new URL(origin).origin !== origin ||
      !n(c.installationGeneration) ||
      !n(c.signingVersion) ||
      !n(c.credentialKeyVersion) ||
      !Number.isSafeInteger(c.subrequestLimit) ||
      c.subrequestLimit < 50 ||
      c.subrequestLimit > 1000 ||
      ![
        c.workspace,
        c.githubToken,
        c.github,
        c.provider,
        c.keySnapshot,
        c.credentialKey,
        c.signingKey,
        c.terms,
        c.currentSource,
        c.source.google,
        c.source.classify,
        c.source.credentials,
      ].every((f) => typeof f === "function")
    )
      return null;
  } catch {
    return null;
  }
  const ref = `refs/tags/${r.tag}`,
    audience = `${origin}/ai/runner`;
  const [org, name] = r.repo.split("/");
  if (
    c.subject !== `repo:${r.repo}:ref:${ref}` &&
    c.subject !== `repo:${org}@${c.githubOwnerId}/${name}@${r.repositoryId}:ref:${ref}`
  )
    return null;
  // Local golden 2-route path uses <=45 physical I/O calls. Leave extra room for every
  // additional eligible attempt. Never start an installation whose promised attempt cap cannot fit.
  const perRequestAttempts = Math.min(16, 2 + Math.floor((c.subrequestLimit - 50) / 15));
  const relArgs = [
    owner.ownerId,
    owner.workspaceId,
    r.repo,
    r.repositoryId,
    r.releaseId,
    r.tag,
    r.commitSha,
    r.releaseDigest,
    audience,
    perRequestAttempts,
    c.installationGeneration,
  ];
  const approved = () => db.one(approvedFuture, relArgs);
  const workspace = async (p: Owner) => {
    if (!same(p, owner)) return null;
    const w = await c.workspace({ ...p });
    return w && same(w, p) ? w : null;
  };
  const resolve = async (p: Owner) => (await workspace(p))?.db ?? null;
  const source = new TranscriptAuthorityStore(db, { ...c.source, workspace });
  const authority = source.resolve.bind(source);
  const apply = hostedApply(db, resolve);
  type Current = { facts: Readonly<CurrentSourceMaterial>; fence: GoogleSourceFence };
  const receipt = (actor: RpcActor | null, current?: Current) =>
    transcriptReceiptStore({
      accepted: (w, id) => (w === owner.workspaceId ? readAccepted(db, w, id) : Promise.resolve(null)),
      workspace: (ownerId, workspaceId) => resolve({ ownerId, workspaceId }),
      validate: validateHostedTranscript,
      signingVersion: c.signingVersion,
      key: c.signingKey,
      withApplyPermit: async (a, fn) =>
        !!actor &&
        !!current &&
        a.sourceId === current.facts.sourceId &&
        a.sourceRevision === current.facts.sourceRevision &&
        (await c.currentSource(current.facts)) &&
        (await apply.permit(a, actor, current.fence, fn)),
    });
  const read = receipt(null).readApplied;
  async function keys() {
    const k = await c.signingKey(c.signingVersion);
    const alg = k?.algorithm as { name: string; length?: number; hash?: { name: string } } | undefined;
    return (
      k?.type === "secret" &&
      !k.extractable &&
      alg?.name === "HMAC" &&
      alg.length === 256 &&
      alg.hash?.name === "SHA-256" &&
      k.usages.includes("sign") &&
      k.usages.includes("verify") &&
      /^[\w-]{43}$/.test(c.credentialKey(c.credentialKeyVersion) ?? "")
    );
  }
  async function load(d: ReleaseIdentity): Promise<Attested | null> {
    if (d.repositoryId !== r.repositoryId || d.githubAttempt !== 1) return null;
    const a = await db.one(
      `SELECT n.generation,n.valid_until_ms FROM ai_runtime_dispatches d JOIN ai_hosted_intents i USING(run_id)
    JOIN ai_runtime_grants g ON (g.run_id,g.dispatch_generation,g.bound_repository_id,g.bound_github_run_id,g.bound_github_attempt)=(d.run_id,d.dispatch_generation,d.repository_id,d.github_run_id,d.github_attempt)
    JOIN ai_hosted_installations n ON n.workspace_id=i.workspace_id WHERE i.state='active' AND g.revoked=0 AND g.expires_ms>${dbNow}
    AND i.install_snapshot=(${installSnapshot("i.workspace_id")}) AND (i.owner_id,i.workspace_id,d.repository_id,d.github_run_id,d.github_attempt)=(?,?,?,?,?)
    AND (n.generation,n.valid_until_ms) IN (${approvedFuture})`,
      [owner.ownerId, owner.workspaceId, d.repositoryId, d.githubRunId, d.githubAttempt, ...relArgs],
    );
    return a && n(a.generation) && n(a.valid_until_ms)
      ? {
          ...d,
          release: r,
          origin,
          subject: c.subject,
          githubOwnerId: c.githubOwnerId,
          approvedUntil: a.valid_until_ms,
          approvalGeneration: a.generation,
        }
      : null;
  }
  const verifier = githubGrantVerifier(
    {
      policy: {
        audience,
        repositoryId: r.repositoryId,
        workflowRef: `${r.repo}/.github/workflows/hosted-ai.yml@${ref}`,
        ref,
        subject: c.subject,
      },
      keySnapshot: c.keySnapshot,
      attestedRelease: hostedReleaseAttestor(load, () => c.githubToken(owner, r), c.github, Date.now),
    },
    Date.now,
  );
  const eligibleBounds = `FROM ai_connections k JOIN ai_credentials cred ON (cred.user_id,cred.connection_id,cred.credential_revision)=(k.user_id,k.id,k.credential_revision)
 JOIN ai_runtime_approvals a ON (a.owner_id,a.connection_id,a.connection_revision,a.credential_revision,a.connection_generation)=(k.user_id,k.id,k.revision,k.credential_revision,k.authorization_generation)
 JOIN ai_hosted_route_bounds b ON (b.owner_id,b.connection_id,b.approval_revision)=(a.owner_id,a.connection_id,a.revision)
 WHERE k.user_id=? AND k.deleted=0 AND k.enabled=1 AND cred.key_version=? AND a.active=1 AND a.billing='known_nonbillable'
 AND b.terms_permit=1 AND b.valid_until_ms>${dbNow} AND b.max_output_tokens<=b.total_tokens AND b.total_tokens<=b.context_limit`;
  async function routes(p: Owner, selected?: readonly string[]) {
    const rows = await db.all(
      `SELECT k.id,a.revision ${eligibleBounds} AND (? IS NULL OR k.id IN (SELECT value FROM json_each(?))) ORDER BY k.id LIMIT 65`,
      [p.ownerId, c.credentialKeyVersion, selected ? 1 : null, JSON.stringify(selected ?? [])],
    );
    const result: PreviewProof["routes"][number][] = [];
    for (const row of rows)
      if (typeof row.id === "string" && n(row.revision)) {
        const t = await c.terms(p, row.id, row.revision);
        if (t) result.push({ id: row.id, approvalRevision: row.revision, ...t, terms: "verified" });
      }
    return result;
  }
  async function status(p: Owner): Promise<HostedRunnerStatus> {
    const ws = await resolve(p),
      enrolled = !!ws && (await isHostedEnrolled(ws, p.ownerId, p.workspaceId));
    const base = { v: 1 as const, stage, enrolled, repository: null, release_sha: null, release_tag: null };
    if (!enrolled || !(await approved()) || !(await keys()))
      return { ...base, runtime: "paused", reason: "unverified" };
    const issuer = await c.keySnapshot(),
      ghToken = await c.githubToken(p, r),
      now = Date.now();
    if (
      issuer?.issuer !== "https://token.actions.githubusercontent.com" ||
      !(issuer.validFrom <= now && issuer.expiresAt > now) ||
      !issuer.keys.size ||
      !ghToken ||
      !/^[A-Za-z0-9._-]{1,1024}$/.test(ghToken) ||
      !(await routes(p)).length ||
      !(await db.one(
        `SELECT 1 FROM ai_verified_transcripts v JOIN ai_transcript_owner_heads o USING(owner_id,workspace_id,epoch)
    JOIN ai_runtime_workspaces w ON (w.owner_id,w.workspace_id,w.authorization_generation)=(v.owner_id,v.workspace_id,v.workspace_generation) AND w.enabled=1
    JOIN ai_preview_authority_heads h ON (h.owner_id,h.workspace_id,h.source_id,h.generation)=(v.owner_id,v.workspace_id,v.source_id,v.head_generation)
    WHERE v.owner_id=? AND v.workspace_id=? AND o.settings_sha IS NOT NULL AND h.valid_until_ms>${dbNow} LIMIT 1`,
        [p.ownerId, p.workspaceId],
      ))
    )
      return { ...base, runtime: "paused", reason: "unverified" };
    return {
      ...base,
      runtime: "ready",
      reason: "ready",
      repository: r.repo,
      release_tag: r.tag,
      release_sha: r.commitSha,
    };
  }
  const consent = new ConsentStore(db, async (p, target, _rev, selected) => {
    // Each authenticated owner entry point checked enrollment/readiness; Workspace slot claim,
    // immutable install guard, and full frozen source/route revalidation remain mandatory.
    // Do not repeat unrelated catalog/enrollment scans on every consent material projection.
    if (!same(p, owner) || !(await approved()) || !(await keys())) return null;
    const view = await source.previewMaterial({ ...p, sourceId: target.source_id });
    if (!view) return null;
    const m = view.manifest;
    if (
      await db.one(
        `SELECT 1 FROM (${completedPlans}) WHERE source_id=? AND plan_id=?
        UNION ALL SELECT 1 FROM (${outstandingHostedSources}) WHERE source_id=? LIMIT 1`,
        [p.ownerId, p.workspaceId, m.sourceId, m.work.primary.plan_id, p.ownerId, p.workspaceId, m.sourceId],
      )
    )
      return null;
    return {
      ...p,
      sourceId: m.sourceId,
      sourceLabel: view.sourceLabel,
      sourceRevision: m.work.primary.source_revision,
      metadataRevision: m.metadataRevision,
      recipe: m.recipe,
      renderDigest: m.messageSha256,
      requiredClasses: m.requiredClasses,
      generation: view.generation,
      validUntilMs: view.validUntilMs,
      capability: "ready",
      routes: await routes(p, selected),
    };
  });
  const ops = controlOperations(
    db,
    consent,
    new HostedGrants(db, verifier),
    async (p, id) => {
      if (!same(p, owner) || !(await approved())) return false;
      const t = await c.githubToken(p, r);
      return !!t && (await dispatchHostedAi(db, id, r, t, c.github)) === "confirmed";
    },
    apply.canRetire,
  );
  // Pre-slot check only: the same request cannot afford two full cross-store consent
  // revalidations. The real queue below still freshly rerenders, verifies policy and
  // atomically consumes the owner confirmation. This read never authorizes anything.
  ops.consentValid = async (p, id) =>
    same(p, owner) &&
    !!(await db.one(
      `SELECT 1 FROM ai_consent_previews c WHERE (c.owner_id,c.workspace_id,c.consent_id)=(?,?,?) AND c.consumed_by_run IS NULL
    AND c.expires_ms>${dbNow} AND NOT EXISTS(SELECT 1 FROM ai_hosted_start_fences f WHERE (f.owner_id,f.workspace_id,f.consent_id)=(c.owner_id,c.workspace_id,c.consent_id))`,
      [p.ownerId, p.workspaceId, id],
    ));
  ops.queue = (p, id) =>
    queueHostedRun(
      db,
      {
        async prepareConsumption(tenant, consentId, runId) {
          const c = await consent.prepareConsumption(tenant, consentId, runId);
          const who = [tenant.ownerId, tenant.workspaceId, c.target.source_id, c.sourceRevision, c.authorityGeneration];
          const head =
            "SELECT body_sha FROM ai_verified_transcripts WHERE (owner_id,workspace_id,source_id,source_revision,head_generation)=(?,?,?,?,?)";
          const facts = await db.one(head, who);
          if (typeof facts?.body_sha !== "string") throw Error("Missing current transcript authority");
          const plan = await planId(tenant, c.target.source_id, c.sourceRevision, facts.body_sha);
          // Final no-duplicate/release-revision checks are part of the same Control write CAS,
          // not just the (potentially stale) UI/catalog/preview answer.
          return {
            ...c,
            guard: {
              sql: `(${c.guard.sql}) AND (${head})=? AND EXISTS(${approvedFuture})
      AND NOT EXISTS(SELECT 1 FROM (${completedPlans}) WHERE source_id=? AND plan_id=?)
      AND NOT EXISTS(SELECT 1 FROM (${outstandingHostedSources}) WHERE source_id=?)`,
              args: [
                ...(c.guard.args ?? []),
                ...who,
                facts.body_sha,
                ...relArgs,
                tenant.ownerId,
                tenant.workspaceId,
                c.target.source_id,
                plan,
                tenant.ownerId,
                tenant.workspaceId,
                c.target.source_id,
              ],
            },
          };
        },
      },
      p,
      id,
    );
  async function original(p: Owner, id: string, repairOnly = false) {
    if (!same(p, owner)) return null;
    const a = await db.all(
      `SELECT a.attempt_id FROM ai_runtime_attempts a JOIN ai_hosted_intents i USING(run_id,workspace_id) WHERE (i.owner_id,i.workspace_id,i.run_id)=(?,?,?) AND a.stage='transcript_extraction' AND a.status IN ('accepted','checkpointed') AND (?=0 OR NOT EXISTS(SELECT 1 FROM ai_hosted_apply_permits ap WHERE ap.run_id=i.run_id AND ap.state='proved' AND i.state IN ('done','cancelled') AND a.status='checkpointed')) LIMIT 2`,
      [p.ownerId, p.workspaceId, id, repairOnly ? 1 : 0],
    );
    return a.length === 1 && typeof a[0]?.attempt_id === "string" ? a[0].attempt_id : null;
  }
  // Also repairs post-Workspace-commit/Control-ACK loss on authenticated owner read, even when
  // a run has already been cancelled. Never dispatches, opens a grant, validates anew or sends.
  const project = ops.read;
  ops.read = async (p, id) => {
    if (same(p, owner)) {
      const attempt = await original(p, id, true);
      if (attempt) await apply.prove(p, id, attempt, read);
    }
    return project(p, id);
  };
  const jobs = hostedJobContext(db, {
    origin,
    verifier,
    workspace,
    authority,
    execution(ctx) {
      const verified: { last: RpcActor | null } = { last: null };
      const verify = async (): Promise<RpcActor | null> => {
        verified.last = null;
        if (!same(ctx.p, owner) || ctx.job.expiresAt <= Date.now() || !(await keys())) return null;
        const grants = new HostedGrants(db, {
          verify: async (e) => (e === ctx.job && ctx.job.expiresAt > Date.now() ? ctx.job : null),
        });
        const v = await grants.authenticate(ctx.p, ctx.run, ctx.generation, ctx.capability, ctx.job);
        if (!v) return null;
        verified.last = {
          ...ctx.p,
          runId: ctx.run,
          leaseHash: await sha256(ctx.capability),
          generation: ctx.generation,
          repositoryId: ctx.job.repositoryId,
          githubRunId: ctx.job.githubRunId,
          githubAttempt: ctx.job.githubAttempt,
          releaseDigest: ctx.job.releaseDigest,
          expiresAt: Math.min(v.expiresAt, ctx.expiresAt),
        };
        return verified.last;
      };
      let activeSource: Current | undefined;
      let turns = 0;
      async function manifest(work: JobWork) {
        activeSource = undefined;
        if (++turns > perRequestAttempts) return null;
        // One owner-scoped Control snapshot of the exact frozen intent + independently
        // attested source and account-bound currentness material. Then re-read Workspace
        // bytes and independently check Drive metadata for this candidate. The old two
        // successive local inspect/render reads cannot substitute the new upstream check.
        const i = await db.one(
          `SELECT i.source_id,i.source_revision,i.render_digest,i.metadata_revision,i.required_classes,
          v.body_sha,v.title_sha,v.class_json,v.drive_version,v.folder_id,v.policy_stamp,
          o.settings_sha,o.settings_version,o.account_sha,
          b.ticket,b.account_id,b.grant_enc,b.grant_scopes,b.grant_sha,b.scopes_sha
         FROM ai_hosted_intents i
         JOIN ai_runtime_workspaces w ON (w.owner_id,w.workspace_id,w.authorization_generation)=(i.owner_id,i.workspace_id,i.authorization_generation) AND w.enabled=1
         JOIN ai_hosted_installations n ON n.workspace_id=i.workspace_id AND n.generation=?
         JOIN ai_verified_transcripts v ON (v.owner_id,v.workspace_id,v.source_id,v.source_revision,v.head_generation,v.workspace_generation)=
          (i.owner_id,i.workspace_id,i.source_id,i.source_revision,i.authority_generation,i.authorization_generation)
         JOIN ai_transcript_owner_heads o USING(owner_id,workspace_id,epoch)
         JOIN ai_preview_authority_heads h ON (h.owner_id,h.workspace_id,h.source_id,h.generation)=(i.owner_id,i.workspace_id,i.source_id,i.authority_generation)
         JOIN ai_hosted_google_bindings b ON (b.owner_id,b.workspace_id,b.auth_generation,b.install_generation)=(i.owner_id,i.workspace_id,i.authorization_generation,n.generation)
         WHERE (i.owner_id,i.workspace_id,i.run_id)=(?,?,?) AND i.state='active' AND i.expires_ms>${dbNow}
         AND h.valid_until_ms>${dbNow} AND i.recipe='transcript.extract.legacy-yaml:v1' AND i.install_snapshot=(${installSnapshot("i.workspace_id")})`,
          [c.installationGeneration, ctx.p.ownerId, ctx.p.workspaceId, ctx.run],
        );
        if (
          !i ||
          typeof i.source_id !== "string" ||
          typeof i.source_revision !== "string" ||
          typeof i.render_digest !== "string" ||
          typeof i.metadata_revision !== "string" ||
          typeof i.required_classes !== "string" ||
          typeof i.body_sha !== "string" ||
          typeof i.title_sha !== "string" ||
          typeof i.class_json !== "string" ||
          typeof i.drive_version !== "string" ||
          typeof i.folder_id !== "string" ||
          typeof i.policy_stamp !== "string" ||
          typeof i.ticket !== "string" ||
          typeof i.settings_sha !== "string" ||
          !n(i.settings_version) ||
          typeof i.account_id !== "string" ||
          typeof i.grant_enc !== "string" ||
          typeof i.grant_scopes !== "string" ||
          typeof i.grant_sha !== "string" ||
          typeof i.scopes_sha !== "string"
        )
          return null;
        const [account, grant, scopes] = await Promise.all([
          sha256(i.account_id),
          sha256(i.grant_enc),
          sha256(i.grant_scopes),
        ]);
        if (account !== i.account_sha || grant !== i.grant_sha || scopes !== i.scopes_sha) return null;
        const ws = await resolve(ctx.p);
        if (!ws) return null;
        const who = { ...ctx.p, sourceId: i.source_id };
        const inherited: unknown = JSON.parse(i.class_json),
          required: unknown = JSON.parse(i.required_classes);
        if (!Array.isArray(required) || !Array.isArray(inherited)) return null;
        // Formatter independently bounds and verifies allowed class shape and every raw byte.
        const att: Awaited<ReturnType<TranscriptAuthority>> = {
          ...who,
          sourceRevision: i.source_revision,
          bodySha256: i.body_sha,
          titleSha256: i.title_sha,
          settingsSha256: i.settings_sha,
          settingsVersion: i.settings_version,
          inheritedClasses: inherited,
          db: ws,
        };
        const r = await renderFrozenHostedTranscript(
          async () => att,
          who,
          {
            sourceRevision: i.source_revision,
            metadataRevision: i.metadata_revision,
            messageSha256: i.render_digest,
            requiredClasses: required,
          },
          work,
        );
        if (!r) return null;
        const facts = Object.freeze({
          ...who,
          sourceRevision: i.source_revision,
          driveVersion: i.drive_version,
          folderId: i.folder_id,
          googleTicket: i.ticket,
          googleGrantEnc: i.grant_enc,
          googleScopes: i.grant_scopes,
        });
        const fence = Object.freeze({
          ticket: i.ticket,
          accountId: i.account_id,
          driveVersion: i.drive_version,
          folderId: i.folder_id,
          grantHash: grant,
          scopesHash: scopes,
          policyStamp: i.policy_stamp,
        });
        if (!(await c.currentSource(facts))) return null;
        activeSource = { facts, fence };
        return { ...r, google: fence };
      }
      async function reconcile(id: string) {
        const proven = await apply.prove(
          ctx.p,
          ctx.run,
          id,
          read,
          (a) =>
            a.claimGeneration === ctx.generation &&
            a.dispatchGeneration === ctx.dispatchGeneration &&
            a.releaseDigest === ctx.job.releaseDigest,
        );
        return proven ? completed(proven) : held();
      }
      return {
        reconcile,
        async execute(work) {
          const attempt = await original(ctx.p, ctx.run);
          if (attempt) {
            const a = await readAccepted(db, ctx.p.workspaceId, attempt);
            if (!a || !sameWork(work, completed(a).receipt.work)) return held();
            return reconcile(attempt);
          }
          const result = await executeHostedTranscript({
            db,
            verify,
            render: () => manifest(work),
            vault: (v) => (v === c.credentialKeyVersion ? c.credentialKey(v) : null),
            fetcher: c.provider,
          });
          if (result.kind !== "accepted") return result;
          const a = await readAccepted(db, ctx.p.workspaceId, result.receipt.attempt_id);
          if (
            !a ||
            a.runId !== ctx.run ||
            !sameWork(work, completed(a).receipt.work) ||
            a.replySha256 !== result.proof.reply_sha256 ||
            a.messageSha256 !== result.proof.message_sha256 ||
            a.settingsVersion !== result.proof.settings_version ||
            a.recipe !== result.proof.recipe
          )
            return held();
          // The gateway reauthenticated this proof AFTER acceptance. permit() atomically rechecks it.
          const v = verified.last;
          if (!v) return held();
          // Even an uncertain Workspace write might have committed; completion is ONLY by independent read.
          await receipt(v, activeSource).commitAccepted(ctx.p.workspaceId, a.attemptId, result.reply);
          return reconcile(a.attemptId);
        },
      };
    },
  });
  return {
    ...jobs,
    ...coordinateHostedRuns(ops),
    consent,
    owner: async (id) => (id === owner.ownerId ? { ...owner } : null),
    status,
    async result(p, id) {
      if (!same(p, owner) || !(await approved())) return null;
      const ws = await resolve(p);
      return ws
        ? readTranscriptResult(
            db,
            ws,
            p,
            id,
            r.releaseDigest,
            c.installationGeneration,
            receipt(null).readAppliedEffect,
          ).catch(() => null)
        : null;
    },
    async catalog(p) {
      const empty = { sources: [], presets: [], bound_preset_id: null };
      if (!same(p, owner)) return empty;
      const ws = await resolve(p);
      if (!ws) return empty;
      const headSql = `SELECT v.source_id,v.title_sha,v.body_sha,v.source_revision,v.head_generation FROM ai_verified_transcripts v
   JOIN ai_transcript_owner_heads o USING(owner_id,workspace_id,epoch)
   JOIN ai_runtime_workspaces w ON (w.owner_id,w.workspace_id,w.authorization_generation)=(v.owner_id,v.workspace_id,v.workspace_generation) AND w.enabled=1
   JOIN ai_preview_authority_heads h ON (h.owner_id,h.workspace_id,h.source_id,h.generation)=(v.owner_id,v.workspace_id,v.source_id,v.head_generation)
   WHERE (v.owner_id,v.workspace_id)=(?,?) AND h.valid_until_ms>${dbNow} AND NOT EXISTS(
    SELECT 1 FROM (${completedPlans}) d WHERE (d.source_id,d.source_revision,d.source_body_sha)=(v.source_id,v.source_revision,v.body_sha)
   ) AND NOT EXISTS(SELECT 1 FROM (${outstandingHostedSources}) h WHERE h.source_id=v.source_id) ORDER BY v.source_id LIMIT 200`;
      const args = [p.ownerId, p.workspaceId, p.ownerId, p.workspaceId, p.ownerId, p.workspaceId],
        heads = await db.all(headSql, args);
      const titles = await ws.all(
        `SELECT file_id,title,modified_time FROM transcripts WHERE status='pending_extraction' AND extracted_yaml IS NULL
    AND exported_batch_id IS NULL AND file_id IN (SELECT value FROM json_each(?)) AND length(CAST(title AS BLOB)) BETWEEN 1 AND 2048`,
        [JSON.stringify(heads.map((h) => h.source_id))],
      );
      const live = await db.all(headSql, args);
      const liveById = new Map(live.map((h) => [h.source_id, h]));
      const sources: { id: string; label: string }[] = [];
      for (const t of titles) {
        if (typeof t.title !== "string" || typeof t.file_id !== "string") continue;
        const sha = await sha256(t.title);
        const h = heads.find((h) => h.source_id === t.file_id);
        const v = liveById.get(t.file_id);
        if (
          !h ||
          !v ||
          h.source_revision !== t.modified_time ||
          v.source_revision !== t.modified_time ||
          h.title_sha !== sha ||
          v.title_sha !== sha ||
          v.head_generation !== h.head_generation ||
          typeof h.body_sha !== "string" ||
          v.body_sha !== h.body_sha ||
          typeof h.source_revision !== "string"
        )
          continue;
        sources.push({ id: t.file_id, label: t.title });
      }
      const rows = await db.all(
        `SELECT p.id,p.name,(b.preset_id IS NOT NULL) AS bound FROM ai_presets p LEFT JOIN ai_bindings b ON
    (b.user_id,b.preset_id,b.context,b.stage)=(p.user_id,p.id,'interactive','transcript_extraction') WHERE p.user_id=? AND p.deleted=0 ORDER BY p.name,p.id LIMIT 200`,
        [p.ownerId],
      );
      const presets = rows.flatMap((i) =>
        typeof i.id === "string" && typeof i.name === "string" ? [{ id: i.id, name: i.name }] : [],
      );
      const bound = rows.find((i) => i.bound === 1)?.id;
      return {
        sources,
        presets,
        bound_preset_id: typeof bound === "string" && presets.some((p) => p.id === bound) ? bound : null,
      };
    },
  };
}
function sameWork(x: JobWork, y: JobWork) {
  return (
    x.stage === y.stage &&
    x.context.length === 0 &&
    Object.keys(y.primary).every(
      (k) => x.primary[k as keyof JobWork["primary"]] === y.primary[k as keyof JobWork["primary"]],
    )
  );
}

// No operator binding in the current deployment. A future bootstrap may supply this trusted
// reader; never discover it from a request, workspace settings, session or ambient secrets.
export async function hostedForEnvironment<T extends object>(
  env: T,
  readDeploymentPolicy?: (env: T) => Promise<HostedInstallation | null>,
) {
  if ((env as { AI_HOSTED_RUNTIME?: string }).AI_HOSTED_RUNTIME !== "enabled" || !readDeploymentPolicy) return null;
  try {
    return createHostedRuntime(await readDeploymentPolicy(env));
  } catch {
    return null;
  }
}
