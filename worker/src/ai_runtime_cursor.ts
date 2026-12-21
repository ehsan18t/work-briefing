// Worker control-plane only. This module accepts a pre-verified RPC actor and a Worker-rendered
// complete transcript, never authority from an HTTP body. The snapshot is a short-lived internal
// CAS operand; it contains encrypted credentials and MUST NOT be returned, persisted or logged.
import type { AiModelOption } from "../../shared/ai.ts";
import type { RuntimeAttemptFence } from "./ai_control_store.ts";
import { type GoogleSourceFence, googleSourceGuard } from "./ai_hosted_google_fence.ts";
import { dbNow, frozenRouteEligible } from "./ai_hosted_runs.ts";
import { type Db, DbError, type Stmt } from "./db.ts";
export type RpcActor = {
  ownerId: string;
  workspaceId: string;
  runId: string;
  generation: number;
  leaseHash: string;
  repositoryId: string;
  githubRunId: string;
  githubAttempt: number;
  releaseDigest: string;
  expiresAt: number;
};
export type ScopedTranscript = {
  sourceId: string;
  sourceRevision: string;
  metadataRevision: string;
  settingsVersion: number;
  unitId: string;
  planId: string;
  endByte: number;
  renderDigest: string;
  requiredClasses: readonly string[];
  google?: GoogleSourceFence;
};
type Query = RpcActor & ScopedTranscript;
export type Candidate = AiModelOption & {
  ordinal: number;
  position: number;
  preset: string;
  presetRevision: number;
  connection: string;
  connectionRevision: number;
  credentialRevision: number;
  connectionGeneration: number;
  approvalRevision: number;
  account: string | null;
  cipher: string;
  keyVersion: number;
  maxWireBytes: number;
  maxOutput: number;
  tokenBound: number;
  contextLimit: number;
  until: number;
  dispatchGeneration: number;
};

// Single statement, repeat inside BEGIN IMMEDIATE. Current preset/route memberships are intentionally
// absent: later editing orders cannot change the approved intent. Live revocation/terms/credentials,
// individual policy and matching nonbillable authorization, auth clock and immutable installation still apply.
const q = (field: string) => `json_extract(x.j,'$.${field}')`;
const snapshot = (google: boolean) => `WITH x(j) AS (VALUES(?)), available AS (
 SELECT json_object('ordinal',j.key,'position',rj.value->>'$.position','preset',i.preset_id,'presetRevision',i.preset_revision,
 'connection',c.id,'connectionRevision',c.revision,'credentialRevision',c.credential_revision,'connectionGeneration',c.authorization_generation,
 'approvalRevision',a.revision,'provider',c.provider,'protocol',c.protocol,'model',c.model,'account',c.account_id,
 'cipher',k.ciphertext,'keyVersion',k.key_version,'tokenBound',bounds.total_tokens,'contextLimit',bounds.context_limit,
 'maxWireBytes',bounds.max_wire_bytes,'maxOutput',bounds.max_output_tokens,'dispatchGeneration',d.dispatch_generation,
 'until',min(g.expires_ms,g.lease_expires_ms,d.claim_expires_ms,h.valid_until_ms,n.valid_until_ms,bounds.valid_until_ms,${q("expiresAt")})) r
 FROM x JOIN ai_hosted_intents i ON (i.owner_id,i.workspace_id,i.run_id,i.lease_hash)=
 (${q("ownerId")},${q("workspaceId")},${q("runId")},${q("leaseHash")}) AND i.state='active'
 JOIN ai_runtime_workspaces w ON (w.workspace_id,w.owner_id,w.authorization_generation)=(i.workspace_id,i.owner_id,i.authorization_generation) AND w.enabled=1
 JOIN ai_runtime_grants g ON (g.run_id,g.workspace_id,g.owner_id,g.authorization_generation,g.selection_json,
 g.settings_revision,g.expires_ms,g.max_attempts,g.max_tokens)=(i.run_id,i.workspace_id,i.owner_id,i.authorization_generation,i.selection_json,
 i.settings_revision,i.expires_ms,i.max_attempts,i.max_tokens) AND g.revoked=0 AND g.mode='transcripts_only'
 JOIN ai_runtime_dispatches d ON (d.run_id,d.dispatch_generation,d.repository_id,d.github_run_id,d.github_attempt,d.claim_generation)=
 (g.run_id,g.dispatch_generation,${q("repositoryId")},${q("githubRunId")},${q("githubAttempt")},${q("generation")})
 AND (d.repository_id,d.github_run_id,d.github_attempt,d.claim_generation)=(g.bound_repository_id,g.bound_github_run_id,g.bound_github_attempt,g.lease_generation)
 JOIN ai_hosted_installations n ON n.workspace_id=i.workspace_id AND
 json_array(n.generation,n.repo,n.repository_id,n.release_id,n.tag,n.commit_sha,n.release_digest,n.audience,n.max_attempts,n.max_tokens,n.valid_until_ms)=i.install_snapshot
 JOIN ai_runtime_dispatch_intents di ON (di.run_id,di.dispatch_generation,di.repository_id,di.repo,di.release_id,di.tag,di.commit_sha,di.release_digest)=
 (d.run_id,d.dispatch_generation,d.repository_id,n.repo,n.release_id,n.tag,n.commit_sha,n.release_digest)
 JOIN ai_consent_previews consent ON (consent.owner_id,consent.workspace_id,consent.consent_id,consent.consumed_by_run,consent.digest,consent.source_id)=
 (i.owner_id,i.workspace_id,i.consent_id,i.run_id,i.consent_digest,i.source_id) AND consent.override_id IS i.override_id
 JOIN ai_preview_authority_heads h ON (h.owner_id,h.workspace_id,h.source_id,h.generation)=(i.owner_id,i.workspace_id,i.source_id,i.authority_generation)
 JOIN json_each(i.route_ids) j
 JOIN json_each(i.routes_snapshot) rj ON rj.key=j.key AND rj.value->>'$.connectionId'=j.value
 JOIN json_each(g.selection_json,'$.stages[0].routes') fr ON fr.key=j.key AND fr.value->>'$.connectionId'=j.value
 JOIN ai_connections c ON (c.user_id,c.id,c.revision,c.credential_revision,c.authorization_generation,c.provider,c.protocol,c.model)=
 (i.owner_id,j.value,rj.value->>'$.connectionRevision',rj.value->>'$.credentialRevision',rj.value->>'$.authorizationGeneration',
 rj.value->>'$.provider',rj.value->>'$.protocol',rj.value->>'$.model') AND c.account_id IS rj.value->>'$.accountId' AND c.deleted=0 AND c.enabled=1
 JOIN ai_credentials k ON (k.user_id,k.connection_id,k.credential_revision)=(c.user_id,c.id,c.credential_revision)
 JOIN ai_runtime_approvals a ON (a.owner_id,a.connection_id,a.revision,a.connection_revision,a.credential_revision,a.connection_generation,
 a.pool_policy_id,a.data_policy_id,a.budget_policy_id)=(c.user_id,c.id,rj.value->>'$.approvalRevision',c.revision,c.credential_revision,
 c.authorization_generation,rj.value->>'$.poolPolicyId',rj.value->>'$.dataPolicyId',rj.value->>'$.budgetPolicyId') AND a.active=1 AND a.billing='known_nonbillable'
 JOIN ai_hosted_route_bounds bounds ON (bounds.owner_id,bounds.connection_id,bounds.approval_revision)=(a.owner_id,a.connection_id,a.revision)
 LEFT JOIN ai_hosted_route_cursor cur ON cur.run_id=i.run_id
 WHERE ${frozenRouteEligible("i", "j.key")} ${google ? `AND ${googleSourceGuard("i", "json_extract(x.j,'$.google')")}` : ""} AND (i.source_id,i.source_revision,i.render_digest,i.metadata_revision,i.recipe)=(${q("sourceId")},${q("sourceRevision")},
 ${q("renderDigest")},${q("metadataRevision")},'transcript.extract.legacy-yaml:v1')
 AND i.selection_json->>'$.job.releaseDigest'=n.release_digest AND n.release_digest=${q("releaseDigest")}
 AND i.selection_json->>'$.job.repositoryId'=d.repository_id AND d.github_attempt=1 AND g.lease_generation>0
 AND json_array_length(i.selection_json,'$.stages')=1 AND i.selection_json->>'$.stages[0].stage'='transcript_extraction'
 AND (i.selection_json->>'$.stages[0].presetId',i.selection_json->>'$.stages[0].presetRevision')=(i.preset_id,i.preset_revision)
 AND (fr.value->>'$.connectionRevision',fr.value->>'$.credentialRevision',fr.value->>'$.authorizationGeneration',fr.value->>'$.provider',
 fr.value->>'$.protocol',fr.value->>'$.model',fr.value->>'$.poolPolicyId',fr.value->>'$.dataPolicyId',fr.value->>'$.budgetPolicyId',fr.value->>'$.maxSpendMicros')
 =(c.revision,c.credential_revision,c.authorization_generation,c.provider,c.protocol,c.model,a.pool_policy_id,a.data_policy_id,a.budget_policy_id,0)
 AND (cur.run_id IS NULL OR cur.unit_id=${q("unitId")}) AND j.key>=coalesce(cur.next_ordinal,0)
 AND json_array_length(i.route_ids) BETWEEN 1 AND 64 AND bounds.terms_permit=1
 AND bounds.total_tokens<=bounds.context_limit AND bounds.max_output_tokens<=bounds.total_tokens
 AND g.used_attempts<g.max_attempts AND bounds.total_tokens<=g.max_tokens-g.reserved_tokens
 AND min(g.expires_ms,g.lease_expires_ms,d.claim_expires_ms,h.valid_until_ms,n.valid_until_ms,bounds.valid_until_ms,${q("expiresAt")})>${dbNow}
 AND NOT EXISTS(SELECT value FROM json_each(x.j,'$.requiredClasses') EXCEPT SELECT value FROM json_each(i.required_classes))
 AND NOT EXISTS(SELECT value FROM json_each(i.required_classes) EXCEPT SELECT value FROM json_each(x.j,'$.requiredClasses'))
 AND NOT EXISTS(SELECT value FROM json_each(i.required_classes) EXCEPT SELECT value FROM json_each(a.allowed_classes_json))
 AND NOT EXISTS(SELECT 1 FROM ai_runtime_route_blocks b WHERE (b.owner_id,b.connection_id)=(c.user_id,c.id) AND max(b.quota_until_ms,b.cooldown_until_ms)>${dbNow})
 AND NOT EXISTS(SELECT 1 FROM ai_runtime_invalid_credentials b WHERE (b.owner_id,b.connection_id,b.credential_revision)=(c.user_id,c.id,c.credential_revision))
 AND NOT EXISTS(SELECT 1 FROM ai_runtime_work_holds t WHERE (t.workspace_id,t.stage,t.unit_id)=(i.workspace_id,'transcript_extraction',${q("unitId")}))
 AND NOT EXISTS(SELECT 1 FROM ai_runtime_source_holds t WHERE (t.workspace_id,t.kind,t.source_id,t.revision)=(i.workspace_id,'transcript',i.source_id,i.source_revision))
 AND NOT EXISTS(SELECT 1 FROM ai_runtime_attempts t WHERE (t.workspace_id,t.stage,t.unit_id)=(i.workspace_id,'transcript_extraction',${q("unitId")})
 AND (t.status='checkpointed' OR (t.run_id=i.run_id AND t.position>=rj.value->>'$.position')))
 ORDER BY j.key LIMIT 64
) SELECT json_group_array(json(r)) FROM available`;
type Control = Pick<Db, "tx">;
const pk = (a: Query) => [a.workspaceId, a.runId, "transcript_extraction", a.unitId] as const;
export async function eligibleRoutes(db: Control, prepared: Query) {
  const param = JSON.stringify(prepared);
  const sql = snapshot(prepared.google !== undefined);
  const [[r] = []] = await db.tx([{ sql: `SELECT (${sql}) AS routes`, args: [param] }], undefined, "read");
  if (typeof r?.routes !== "string") return null;
  const original = r.routes;
  const rows = Object.freeze((JSON.parse(original) as Candidate[]).map((c) => Object.freeze(c)));
  // No raw snapshot/secret is an outside-facing capability. The closure reruns the identical
  // ordered projection, including ALL earlier routes and the DB clock, inside the single debit tx.
  async function reserve(chosen: Candidate): Promise<RuntimeAttemptFence | null> {
    if (!rows.includes(chosen)) return null;
    const a = JSON.parse(param) as Query;
    const key = pk(a),
      id = crypto.randomUUID(),
      m = a.renderDigest;
    const stmts: Stmt[] = [
      {
        sql: `INSERT INTO ai_runtime_units VALUES(?,?,?,?,'interactive',?,1,1,?,?,?,?,?,?,?,?,?,?,0)
    ON CONFLICT(workspace_id,run_id,stage,unit_id) DO UPDATE SET manifest_id=excluded.manifest_id, revision=ai_runtime_units.revision+1,
    current=1,preset_id=excluded.preset_id,preset_revision=excluded.preset_revision,position=excluded.position,
    connection_id=excluded.connection_id,connection_revision=excluded.connection_revision,credential_revision=excluded.credential_revision,
    connection_generation=excluded.connection_generation,approval_revision=excluded.approval_revision,token_bound=excluded.token_bound,context_limit=excluded.context_limit`,
        args: [
          ...key,
          m,
          chosen.preset,
          chosen.presetRevision,
          chosen.position,
          chosen.connection,
          chosen.connectionRevision,
          chosen.credentialRevision,
          chosen.connectionGeneration,
          chosen.approvalRevision,
          chosen.tokenBound,
          chosen.contextLimit,
        ],
      },
      {
        sql: `INSERT INTO ai_runtime_attempts(attempt_id,workspace_id,run_id,stage,unit_id,manifest_id,position,connection_id,credential_revision,token_bound,status,
    preset_id,preset_revision,connection_revision,approval_revision,dispatch_generation,claim_generation) VALUES(?,?,?,?,?,?,?,?,?,?,'reserved',?,?,?,?,?,?)`,
        args: [
          id,
          ...key,
          m,
          chosen.position,
          chosen.connection,
          chosen.credentialRevision,
          chosen.tokenBound,
          chosen.preset,
          chosen.presetRevision,
          chosen.connectionRevision,
          chosen.approvalRevision,
          chosen.dispatchGeneration,
          a.generation,
        ],
      },
      {
        sql: `INSERT INTO ai_runtime_attempt_evidence VALUES(?,?,?,'known_nonbillable',json_array(json_array('transcript',?,?)),NULL)`,
        args: [id, a.ownerId, chosen.provider, a.sourceId, a.sourceRevision],
      },
      {
        sql: `INSERT INTO ai_runtime_work_holds VALUES(?,'transcript_extraction',?,?)`,
        args: [a.workspaceId, a.unitId, id],
      },
      {
        sql: `INSERT INTO ai_runtime_source_holds VALUES(?,'transcript',?,?,?)`,
        args: [a.workspaceId, a.sourceId, a.sourceRevision, id],
      },
      {
        sql: `INSERT INTO ai_hosted_transcript_attempts VALUES(?,?,?,?,?,?,?,?,?,?,NULL)`,
        args: [
          id,
          chosen.ordinal,
          a.sourceId,
          a.sourceRevision,
          a.metadataRevision,
          a.planId,
          a.settingsVersion,
          m,
          a.releaseDigest,
          a.endByte,
        ],
      },
      {
        sql: `INSERT INTO ai_hosted_route_cursor VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET next_ordinal=excluded.next_ordinal`,
        args: [a.runId, a.unitId, chosen.ordinal + 1],
      },
      {
        sql: `UPDATE ai_runtime_grants SET used_attempts=used_attempts+1,reserved_tokens=reserved_tokens+? WHERE run_id=?`,
        args: [chosen.tokenBound, a.runId],
      },
    ];
    try {
      await db.tx(stmts, { sql: `(${sql})=?`, args: [param, original] });
    } catch (e) {
      if (e instanceof DbError && e.guard) return null;
      throw e;
    }
    return {
      workspaceId: a.workspaceId,
      runId: a.runId,
      unitId: a.unitId,
      stage: "transcript_extraction",
      attemptId: id,
      ownerId: a.ownerId,
      dispatchGeneration: chosen.dispatchGeneration,
      claimGeneration: a.generation,
      manifestId: m,
    };
  }
  return { rows, reserve };
}
