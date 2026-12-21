// Cross-store protocol: intent/permit decisions in Control; the slot CAS under Workspace's
// write lock independently excludes a cancelled/superseded writer. Never steal an expired permit.
import { acknowledgeRuntimeReceipt } from "./ai_attempt_settlement.ts";
import { dbNow, frozenRouteEligible, installSnapshot } from "./ai_hosted_runs.ts";
import type { Owner } from "./ai_runtime.ts";
import type { RpcActor } from "./ai_runtime_cursor.ts";
import type { AcceptedTranscriptAttempt as Accepted } from "./ai_transcript_receipts.ts";
import type { Db } from "./db.ts";

const joins = `FROM ai_hosted_intents i JOIN ai_runtime_attempts a ON (a.workspace_id,a.run_id,a.stage)=(i.workspace_id,i.run_id,'transcript_extraction')
 JOIN ai_hosted_transcript_attempts t ON (t.attempt_id,t.source_id,t.source_revision,t.metadata_revision,t.render_digest,t.release_digest)
 =(a.attempt_id,i.source_id,i.source_revision,i.metadata_revision,i.render_digest,i.selection_json->>'$.job.releaseDigest')
 JOIN ai_runtime_grants g ON (g.owner_id,g.workspace_id,g.run_id,g.authorization_generation,g.dispatch_generation,g.selection_json,g.mode)
 =(i.owner_id,i.workspace_id,i.run_id,i.authorization_generation,a.dispatch_generation,i.selection_json,'transcripts_only')
 JOIN ai_runtime_attempt_evidence e ON (e.attempt_id,e.owner_id,e.billing,e.settlement_key)=(a.attempt_id,i.owner_id,'known_nonbillable','["accepted",null,null]')
 JOIN ai_runtime_dispatches d ON (d.run_id,d.dispatch_generation,d.claim_generation,d.repository_id,d.github_run_id,d.github_attempt)
 =(i.run_id,a.dispatch_generation,a.claim_generation,g.bound_repository_id,g.bound_github_run_id,g.bound_github_attempt)
 JOIN ai_consent_previews cp ON (cp.owner_id,cp.workspace_id,cp.consent_id,cp.consumed_by_run,cp.digest)=(i.owner_id,i.workspace_id,i.consent_id,i.run_id,i.consent_digest)`;
const acceptedWhere = `a.workspace_id=? AND a.attempt_id=? AND a.status IN ('accepted','checkpointed') AND t.reply_digest IS NOT NULL
 AND a.manifest_id=t.render_digest AND a.claim_generation=g.lease_generation AND i.recipe='transcript.extract.legacy-yaml:v1'
 AND e.primary_keys_json=json_array(json_array('transcript',t.source_id,t.source_revision))`;
const projection = `i.owner_id AS ownerId,i.workspace_id AS workspaceId,i.run_id AS runId,a.attempt_id AS attemptId,a.stage,
 a.unit_id AS unitId,a.manifest_id AS manifestId,i.authorization_generation AS authorizationGeneration,a.dispatch_generation AS dispatchGeneration,
 a.claim_generation AS claimGeneration,g.mode,t.source_id AS sourceId,t.source_revision AS sourceRevision,t.plan_id AS planId,
 t.end_byte AS partBytes,t.settings_version AS settingsVersion,t.metadata_revision AS metadataRevision,t.release_digest AS releaseDigest,
 i.recipe,t.render_digest AS messageSha256,t.reply_digest AS replySha256`;
export async function readAccepted(db: Db, w: string, id: string): Promise<Accepted | null> {
  const row = await db.one(`SELECT ${projection} ${joins} WHERE ${acceptedWhere}`, [w, id]);
  // Exact typed columns above; receipt store independently validates shape/ranges/digests on both reads.
  return row ? (row as Accepted) : null;
}
// Safe with the send runtime absent or rotated. It closes only the pending writer
// interlock. This function deliberately does not trust or release any attempt/effect holds.
export async function closeCancelledHostedApply(control: Db, p: Owner, ws: Db, run: string): Promise<void> {
  if (!(await control.one("SELECT 1 FROM sqlite_schema WHERE name='ai_hosted_apply_permits' AND type='table'"))) return;
  const args = [p.ownerId, p.workspaceId, run];
  const row = await control.one(
    `SELECT ap.attempt_id FROM ai_hosted_apply_permits ap JOIN ai_hosted_intents i USING(run_id)
   WHERE (i.owner_id,i.workspace_id,i.run_id)=(?,?,?) AND i.state='cancelled' AND ap.state='pending'`,
    args,
  );
  if (typeof row?.attempt_id !== "string") return;
  // Barrier acquired under the Workspace writer lock with the exact cancelled slot; all
  // previous writers settled before it, and subsequent apply guards will see revoked scope.
  const [rows] = await ws.tx([
    {
      sql: "UPDATE ai_hosted_workspace_slot SET cancelled=1 WHERE (owner_id,workspace_id,run_id)=(?,?,?) AND cancelled=1 RETURNING run_id",
      args,
    },
  ]);
  if (rows?.[0]?.run_id !== run) return;
  await control.run(
    `UPDATE ai_hosted_apply_permits SET state='barrier' WHERE (run_id,attempt_id)=(?,?) AND state='pending'
   AND EXISTS(SELECT 1 FROM ai_hosted_intents WHERE (owner_id,workspace_id,run_id)=(?,?,?) AND state='cancelled')`,
    [run, row.attempt_id, ...args],
  );
}
type SignedRead = (w: string, id: string) => Promise<Accepted | null>;
export function hostedApply(control: Db, resolve: (p: Owner) => Promise<Db | null>) {
  async function permit(a: Readonly<Accepted>, actor: RpcActor, apply: (until: number) => Promise<boolean>) {
    if (
      actor.ownerId !== a.ownerId ||
      actor.workspaceId !== a.workspaceId ||
      actor.runId !== a.runId ||
      actor.generation !== a.claimGeneration ||
      actor.releaseDigest !== a.releaseDigest
    )
      return false;
    const nonce = crypto.randomUUID();
    const r = await control.one(
      `INSERT INTO ai_hosted_apply_permits(attempt_id,run_id,nonce,source_body_sha,until_ms,state)
   SELECT a.attempt_id,i.run_id,?,v.body_sha,min(?,i.expires_ms,g.lease_expires_ms,d.claim_expires_ms,h.valid_until_ms,n.valid_until_ms,b.valid_until_ms,${dbNow}+15000),'pending'
   ${joins} JOIN ai_runtime_workspaces w ON (w.workspace_id,w.owner_id,w.authorization_generation)=(i.workspace_id,i.owner_id,i.authorization_generation) AND w.enabled=1
   JOIN ai_preview_authority_heads h ON (h.owner_id,h.workspace_id,h.source_id,h.generation)=(i.owner_id,i.workspace_id,i.source_id,i.authority_generation)
   JOIN ai_verified_transcripts v ON (v.owner_id,v.workspace_id,v.source_id,v.source_revision,v.head_generation,v.workspace_generation)=(i.owner_id,i.workspace_id,t.source_id,t.source_revision,i.authority_generation,i.authorization_generation)
   JOIN ai_hosted_installations n ON n.workspace_id=i.workspace_id
   JOIN ai_hosted_route_bounds b ON (b.owner_id,b.connection_id,b.approval_revision)=(i.owner_id,a.connection_id,a.approval_revision) AND b.terms_permit=1
   WHERE ${acceptedWhere} AND a.status='accepted' AND g.revoked=0 AND i.state='active' AND i.lease_hash=?
   AND(d.repository_id,d.github_run_id,d.github_attempt)=(?,?,?) AND i.install_snapshot=(${installSnapshot("i.workspace_id")})
   AND ${frozenRouteEligible("i", "t.grant_ordinal")}
   AND min(?,i.expires_ms,g.lease_expires_ms,d.claim_expires_ms,h.valid_until_ms,n.valid_until_ms,b.valid_until_ms)>${dbNow}
   AND EXISTS(SELECT 1 FROM ai_runtime_work_holds wh WHERE (wh.workspace_id,wh.stage,wh.unit_id,wh.attempt_id)=(a.workspace_id,a.stage,a.unit_id,a.attempt_id))
   AND EXISTS(SELECT 1 FROM ai_runtime_source_holds sh WHERE (sh.workspace_id,sh.kind,sh.source_id,sh.revision,sh.attempt_id)=(a.workspace_id,'transcript',t.source_id,t.source_revision,a.attempt_id))
   ON CONFLICT DO NOTHING RETURNING nonce,until_ms`,
      [
        nonce,
        actor.expiresAt,
        a.workspaceId,
        a.attemptId,
        actor.leaseHash,
        actor.repositoryId,
        actor.githubRunId,
        actor.githubAttempt,
        actor.expiresAt,
      ],
    );
    // If either acknowledgment is lost, leave the permit pending. No retry, replacement or TTL cleanup.
    return r?.nonce === nonce && typeof r.until_ms === "number" && (await apply(r.until_ms));
  }
  async function prove(
    p: Owner,
    run: string,
    id: string,
    read: SignedRead,
    scope: (a: Readonly<Accepted>) => boolean = () => true,
  ) {
    const a = await readAccepted(control, p.workspaceId, id);
    if (
      !a ||
      a.ownerId !== p.ownerId ||
      a.workspaceId !== p.workspaceId ||
      a.runId !== run ||
      a.attemptId !== id ||
      !scope(a)
    )
      return null;
    const proof: { signed: Accepted | null } = { signed: null };
    if (
      (await acknowledgeRuntimeReceipt(control, a, async (w, attempt) => {
        proof.signed = await read(w, attempt);
        return proof.signed;
      })) !== "complete" ||
      !proof.signed
    )
      return null;
    await control.tx(
      [
        {
          sql: "UPDATE ai_hosted_apply_permits SET state='proved' WHERE (run_id,attempt_id)=(?,?) AND state IN ('pending','proved','barrier')",
          args: [run, id],
        },
        {
          sql: "UPDATE ai_hosted_intents SET state='done',lease_hash=NULL WHERE (owner_id,workspace_id,run_id)=(?,?,?) AND state='active'",
          args: [p.ownerId, p.workspaceId, run],
        },
      ],
      {
        sql: `EXISTS(SELECT 1 ${joins} JOIN ai_hosted_apply_permits ap ON (ap.run_id,ap.attempt_id)=(i.run_id,a.attempt_id)
    WHERE ${acceptedWhere} AND i.owner_id=? AND i.run_id=? AND a.status='checkpointed')`,
        args: [p.workspaceId, id, p.ownerId, run],
      },
    );
    return proof.signed;
  }
  async function canRetire(p: Owner, run: string) {
    const args = [p.ownerId, p.workspaceId, run];
    const r = await control.one(
      `SELECT i.state,ap.attempt_id,ap.state AS permit FROM ai_hosted_intents i LEFT JOIN ai_hosted_apply_permits ap USING(run_id)
    WHERE (i.owner_id,i.workspace_id,i.run_id)=(?,?,?) AND i.state IN ('done','cancelled')`,
      args,
    );
    if (!r) return false;
    if (r.permit === "pending") {
      if (r.state !== "cancelled") return false;
      const ws = await resolve(p);
      if (!ws) return false;
      await closeCancelledHostedApply(control, p, ws, run);
    }
    return !!(await control.one(
      `SELECT 1 FROM ai_hosted_intents i WHERE (i.owner_id,i.workspace_id,i.run_id)=(?,?,?) AND i.state IN ('done','cancelled')
    AND NOT EXISTS(SELECT 1 FROM ai_hosted_apply_permits ap WHERE ap.run_id=i.run_id AND ap.state='pending')
    AND NOT EXISTS(SELECT 1 FROM ai_runtime_work_holds h JOIN ai_runtime_attempts a USING(attempt_id) WHERE a.run_id=i.run_id)`,
      args,
    ));
  }
  return { permit, prove, canRetire };
}
