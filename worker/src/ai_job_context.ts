// Narrow binding between verified job-only HTTP, Control grants and the Worker-side execution
// adapter. Never selects a workspace, transcript, manifest, destination, or charge from job input.
import { type JobWork, TRANSCRIPT_RECIPE } from "../../shared/ai_job_wire.ts";
import { HostedGrants } from "./ai_grant_store.ts";
import type { GrantJobVerifier, VerifiedGrantJob } from "./ai_grants.ts";
import { dbNow, installSnapshot } from "./ai_hosted_runs.ts";
import type { ActiveJob, JobApiPorts } from "./ai_job_api.ts";
import { mirrorHostedClaim, type Owner, type Prepared, uuid } from "./ai_runtime.ts";
import { inspectHostedTranscript, type TranscriptAuthority } from "./ai_transcript_render.ts";
import type { Db } from "./db.ts";

type TrustedExecution = Readonly<{
  p: Owner;
  run: string;
  dispatchGeneration: number;
  generation: number;
  job: Readonly<VerifiedGrantJob>;
  capability: string;
  expiresAt: number;
}>;
type ContextPorts = {
  origin: string;
  verifier: GrantJobVerifier;
  workspace(p: Owner): Promise<(Owner & { db: Db }) | null>;
  authority: TranscriptAuthority;
  // Execute must do a final Control CAS (including fresh proof/lease/time) in the gateway;
  // reconcile must use protected receipts and exact persisted attempt proof, never send.
  execution(ctx: TrustedExecution): Pick<ActiveJob, "execute" | "reconcile">;
};
const pinned = [
  "issuer",
  "audience",
  "repositoryId",
  "workflowRef",
  "workflowSha",
  "ref",
  "event",
  "releaseDigest",
] as const;
export function hostedJobContext(
  control: Db,
  ports: ContextPorts,
): { job: JobApiPorts; prepare(j: VerifiedGrantJob, r: string): Promise<Prepared | null> } {
  const verified = new WeakSet<VerifiedGrantJob>();
  const verifier: GrantJobVerifier = {
    async verify(bearer) {
      if (typeof bearer !== "string") return null;
      const value = await ports.verifier.verify(bearer);
      if (
        !value ||
        !Number.isSafeInteger(value.expiresAt) ||
        value.expiresAt <= Date.now() ||
        value.event !== "workflow_dispatch" ||
        value.issuer !== "https://token.actions.githubusercontent.com" ||
        value.audience !== `${ports.origin}/ai/runner` ||
        value.githubAttempt !== 1
      )
        return null;
      const j = Object.freeze({ ...value });
      verified.add(j);
      return j;
    },
  };
  async function scope(j: VerifiedGrantJob, run: string) {
    if (!uuid(run) || j.expiresAt <= Date.now()) return null;
    const row = await control.one(
      `SELECT i.owner_id,i.workspace_id,i.source_id,i.source_revision,i.metadata_revision,i.recipe,i.render_digest,i.required_classes,i.consent_id,g.dispatch_generation
      FROM ai_hosted_intents i JOIN ai_runtime_workspaces w ON (w.owner_id,w.workspace_id,w.authorization_generation)=(i.owner_id,i.workspace_id,i.authorization_generation) AND w.enabled=1
      JOIN ai_preview_authority_heads h ON (h.owner_id,h.workspace_id,h.source_id,h.generation)=(i.owner_id,i.workspace_id,i.source_id,i.authority_generation)
      JOIN ai_consent_previews c ON (c.owner_id,c.workspace_id,c.consent_id,c.consumed_by_run,c.digest)=(i.owner_id,i.workspace_id,i.consent_id,i.run_id,i.consent_digest)
      JOIN ai_runtime_grants g ON (g.owner_id,g.workspace_id,g.run_id,g.authorization_generation,g.selection_json)=(i.owner_id,i.workspace_id,i.run_id,i.authorization_generation,i.selection_json)
      JOIN ai_runtime_dispatches d ON (d.run_id,d.dispatch_generation,d.repository_id,d.github_run_id,d.github_attempt)=(g.run_id,g.dispatch_generation,g.bound_repository_id,g.bound_github_run_id,g.bound_github_attempt)
      WHERE i.run_id=? AND i.state='active' AND i.expires_ms>${dbNow} AND h.valid_until_ms>${dbNow} AND g.expires_ms>${dbNow}
      AND i.recipe='transcript.extract.legacy-yaml:v1' AND g.mode='transcripts_only' AND g.revoked=0 AND g.dispatch_generation=1
      AND i.install_snapshot=(${installSnapshot("i.workspace_id")})
      AND (d.repository_id,d.github_run_id,d.github_attempt)=(?,?,?)
      AND json_extract(i.selection_json,'$.job.workflowRef')=json_extract(i.install_snapshot,'$[1]')||'/.github/workflows/hosted-ai.yml@refs/tags/'||json_extract(i.install_snapshot,'$[4]')
      AND ${pinned.map((k) => `json_extract(i.selection_json,'$.job.${k}')=?`).join(" AND ")}`,
      [run, j.repositoryId, j.githubRunId, j.githubAttempt, ...pinned.map((k) => j[k])],
    );
    if (
      !row ||
      typeof row.owner_id !== "string" ||
      typeof row.workspace_id !== "string" ||
      typeof row.source_id !== "string"
    )
      return null;
    return {
      p: { ownerId: row.owner_id, workspaceId: row.workspace_id },
      source: row.source_id,
      revision: row.source_revision,
      metadata: row.metadata_revision,
      digest: row.render_digest,
      classes: row.required_classes,
      consent: row.consent_id,
      dispatch: Number(row.dispatch_generation),
    };
  }
  async function workspace(p: Owner) {
    const bound = await ports.workspace({ ...p });
    return bound && bound.ownerId === p.ownerId && bound.workspaceId === p.workspaceId ? bound.db : null;
  }
  async function slot(db: Db, p: Owner, run: string, consent: unknown, dispatch: number, generation: number) {
    if (typeof consent !== "string") return false;
    return !!(await db.one(
      `SELECT 1 FROM ai_hosted_workspace_slot s JOIN ai_hosted_workspace_enrollment e USING(owner_id,workspace_id) WHERE s.singleton=1 AND e.singleton=1 AND (s.owner_id,s.workspace_id,s.run_id,s.consent_id)=(?,?,?,?) AND s.cancelled=0 AND s.mode='transcripts_only' AND s.dispatch_generation=? AND s.claim_generation=?
      AND NOT EXISTS(SELECT 1 FROM runs WHERE state IN ('queued','dispatched','running'))`,
      [p.ownerId, p.workspaceId, run, consent, dispatch, generation],
    ));
  }
  // The outer verifier mints single-invocation immutable JS identities; untrusted JSON cannot
  // create one. Never accept an unverified object as grant evidence or cache a bearer across RPCs.
  const grantFor = (j: VerifiedGrantJob) =>
    new HostedGrants(control, { verify: async (x) => (x === j && j.expiresAt > Date.now() ? j : null) });
  return {
    async prepare(j, run) {
      if (!verified.delete(j)) return null;
      const s = await scope(j, run);
      if (!s) return null;
      const ws = await workspace(s.p);
      if (!ws || !(await slot(ws, s.p, run, s.consent, 0, 0))) return null;
      const m = await inspectHostedTranscript(ports.authority, { ...s.p, sourceId: s.source });
      if (
        !m ||
        m.ownerId !== s.p.ownerId ||
        m.workspaceId !== s.p.workspaceId ||
        m.sourceId !== s.source ||
        m.metadataRevision !== s.metadata ||
        m.messageSha256 !== s.digest ||
        m.work.primary.source_revision !== s.revision ||
        typeof s.classes !== "string"
      )
        return null;
      const classes: unknown = JSON.parse(s.classes);
      if (
        !Array.isArray(classes) ||
        classes.length !== m.requiredClasses.length ||
        !m.requiredClasses.every((k) => classes.includes(k))
      )
        return null;
      const part = m.work.primary;
      if (
        m.recipe !== TRANSCRIPT_RECIPE ||
        part.source_kind !== "transcript" ||
        part.ordinal !== 0 ||
        part.start_byte !== 0 ||
        part.source_id !== s.source ||
        JSON.stringify(await scope(j, run)) !== JSON.stringify(s) ||
        !(await slot(ws, s.p, run, s.consent, 0, 0)) ||
        j.expiresAt <= Date.now()
      )
        return null;
      const work: JobWork = {
        stage: "transcript_extraction",
        primary: { ...part, source_kind: "transcript", ordinal: 0, start_byte: 0 },
        context: [],
      };
      return {
        workspace_id: s.p.workspaceId,
        work,
        recipe: m.recipe,
        message_sha256: m.messageSha256,
        settings_version: m.settingsVersion,
      };
    },
    job: {
      origin: ports.origin,
      now: Date.now,
      verifier,
      async claim(j, run) {
        if (!verified.delete(j)) return { kind: "held" };
        const s = await scope(j, run.app_run_id);
        if (!s || s.p.workspaceId !== run.workspace_id) return { kind: "held" };
        const ws = await workspace(s.p);
        if (!ws || !(await slot(ws, s.p, run.app_run_id, s.consent, 0, 0))) return { kind: "held" };
        const claim = await grantFor(j).claim(s.p, run.app_run_id, j);
        if (
          !claim ||
          claim.appRunId !== run.app_run_id ||
          !(await mirrorHostedClaim(ws, s.p, run.app_run_id, s.dispatch, claim.claimGeneration)) ||
          !(await slot(ws, s.p, run.app_run_id, s.consent, s.dispatch, claim.claimGeneration)) ||
          !(await grantFor(j).authenticate(s.p, claim.appRunId, claim.claimGeneration, claim.token, j))
        )
          return { kind: "held" };
        return {
          ...run,
          kind: "claimed",
          claim_generation: claim.claimGeneration,
          expires_at_ms: Math.min(j.expiresAt, claim.expiresAt),
          lease_token: claim.token,
        };
      },
      async open(j, run, generation, capability) {
        if (!verified.delete(j)) return null;
        const s = await scope(j, run.app_run_id);
        if (!s || s.p.workspaceId !== run.workspace_id) return null;
        const ws = await workspace(s.p);
        if (!ws || !(await slot(ws, s.p, run.app_run_id, s.consent, s.dispatch, generation))) return null;
        const actor = await grantFor(j).authenticate(s.p, run.app_run_id, generation, capability, j);
        if (!actor) return null;
        const bound = ports.execution(
          Object.freeze({
            p: Object.freeze(s.p),
            run: run.app_run_id,
            dispatchGeneration: s.dispatch,
            generation,
            job: j,
            capability,
            expiresAt: actor.expiresAt,
          }),
        );
        return {
          ...run,
          claim_generation: generation,
          expires_at_ms: actor.expiresAt,
          execute: bound.execute,
          reconcile: bound.reconcile,
        };
      },
    },
  };
}
