// Unwired control-DB persistence primitive, NOT a grant issuer, verifier, send API or RouteStore.
// New holds support Worker-only settlement. No paid budgets or automatic rollbacks,
// TTL releases, retries, remote reads, or new allowance if the response to a committed reservation is lost.
import type { AiContext, AiModelOption, AiStage } from "../../shared/ai.ts";
import { type Db, DbError } from "./db.ts";

export type RuntimeUnitKey = { workspaceId: string; runId: string; stage: AiStage; unitId: string };
export type RuntimeAttemptFence = RuntimeUnitKey & {
  ownerId: string;
  attemptId: string;
  manifestId: string;
  dispatchGeneration: number;
  claimGeneration: number;
};
type Source = { kind: string; id: string; revision: string; primary: 0 | 1; classes: string[] };
export type RuntimeProjection = RuntimeUnitKey &
  AiModelOption & {
    ownerId: string;
    authorizationGeneration: number;
    dispatchGeneration: number;
    selection: unknown;
    grantExpiresMs: number;
    leaseExpiresMs: number;
    repositoryId: string;
    githubRunId: string;
    githubAttempt: number;
    claimGeneration: number;
    claimExpiresMs: number;
    mode: "transcripts_only" | "full";
    context: AiContext;
    settingsRevision: number;
    bindingRevision: number;
    presetId: string;
    presetRevision: number;
    position: number;
    connectionId: string;
    connectionRevision: number;
    credentialRevision: number;
    connectionGeneration: number;
    accountId: string | null;
    poolPolicyId: string;
    dataPolicyId: string;
    budgetPolicyId: string;
    approvalRevision: number;
    allowedClasses: string[];
    manifestId: string;
    unitRevision: number;
    sources: Source[];
    tokenBound: number;
    contextLimit: number;
    maxAttempts: number;
    maxTokens: number;
    usedAttempts: number;
    reservedTokens: number;
  };

// Use the DB's clock when holding the write lock; never substitute a timestamp captured before a DB/network wait.
const nowMs = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const sources = `SELECT s.*,h.revision AS head_revision
  FROM ai_runtime_unit_sources s
  LEFT JOIN ai_runtime_source_heads h ON (h.workspace_id,h.kind,h.source_id)=(s.workspace_id,s.kind,s.source_id)
  WHERE (s.workspace_id,s.run_id,s.stage,s.unit_id)=(u.workspace_id,u.run_id,u.stage,u.unit_id)`;

// The same statement is evaluated twice: once for the trusted D/F validator and again INSIDE BEGIN IMMEDIATE.
// Compare the exact raw canonical SQL projection, not values returned/modified by a callback. Changes which
// make a row ineligible remove it from the result; harmless eligible changes need not prevent progress.
const projection = `SELECT json_object(
  'workspaceId',w.workspace_id,'runId',g.run_id,'stage',u.stage,'unitId',u.unit_id,'ownerId',w.owner_id,
  'authorizationGeneration',w.authorization_generation,'dispatchGeneration',d.dispatch_generation,
  'selection',json(g.selection_json),'grantExpiresMs',g.expires_ms,'leaseExpiresMs',g.lease_expires_ms,'mode',g.mode,
  'repositoryId',d.repository_id,'githubRunId',d.github_run_id,'githubAttempt',d.github_attempt,
  'claimGeneration',d.claim_generation,'claimExpiresMs',d.claim_expires_ms,
  'context',u.context,'settingsRevision',v.revision,'bindingRevision',b.revision,
  'presetId',p.id,'presetRevision',p.revision,'position',u.position,'connectionId',c.id,
  'provider',c.provider,'protocol',c.protocol,'model',c.model,'accountId',c.account_id,'connectionRevision',c.revision,
  'credentialRevision',c.credential_revision,'connectionGeneration',c.authorization_generation,
  'poolPolicyId',a.pool_policy_id,'dataPolicyId',a.data_policy_id,'budgetPolicyId',a.budget_policy_id,
  'approvalRevision',a.revision,'allowedClasses',json(a.allowed_classes_json),
  'manifestId',u.manifest_id,'unitRevision',u.revision,'tokenBound',u.token_bound,'contextLimit',u.context_limit,
  'maxAttempts',g.max_attempts,'maxTokens',g.max_tokens,'usedAttempts',g.used_attempts,'reservedTokens',g.reserved_tokens,
  'sources',(SELECT json_group_array(json_object('kind',kind,'id',source_id,'revision',revision,
    'primary',is_primary,'classes',json(classes_json))) FROM (${sources} ORDER BY kind,source_id))
) AS snapshot FROM ai_runtime_units u
JOIN ai_runtime_workspaces w ON w.workspace_id=u.workspace_id AND w.enabled=1
JOIN ai_runtime_grants g ON (g.workspace_id,g.run_id)=(w.workspace_id,u.run_id) AND g.revoked=0
  AND (g.owner_id,g.authorization_generation)=(w.owner_id,w.authorization_generation)
JOIN ai_runtime_dispatches d ON d.run_id=g.run_id AND d.dispatch_generation=g.dispatch_generation
  AND (g.bound_repository_id,g.bound_github_run_id,g.bound_github_attempt,g.lease_generation)=
      (d.repository_id,d.github_run_id,d.github_attempt,d.claim_generation)
JOIN ai_settings_versions v ON v.user_id=w.owner_id AND v.revision=g.settings_revision
JOIN ai_bindings b ON (b.user_id,b.context,b.stage,b.preset_id)=(w.owner_id,u.context,u.stage,u.preset_id)
JOIN ai_presets p ON (p.user_id,p.id,p.revision)=(w.owner_id,u.preset_id,u.preset_revision) AND p.deleted=0
JOIN ai_preset_routes r ON (r.user_id,r.preset_id,r.position,r.connection_id)=(w.owner_id,p.id,u.position,u.connection_id)
JOIN ai_connections c ON (c.user_id,c.id,c.revision,c.credential_revision,c.authorization_generation)=
  (w.owner_id,u.connection_id,u.connection_revision,u.credential_revision,u.connection_generation) AND c.enabled=1 AND c.deleted=0
JOIN ai_credentials k ON (k.user_id,k.connection_id,k.credential_revision)=(w.owner_id,c.id,c.credential_revision)
JOIN ai_runtime_approvals a ON (a.owner_id,a.connection_id,a.revision,a.connection_revision,a.credential_revision,a.connection_generation)
  =(w.owner_id,c.id,u.approval_revision,c.revision,c.credential_revision,c.authorization_generation)
  AND a.active=1 AND a.billing='known_nonbillable'
WHERE (u.workspace_id,u.run_id,u.stage,u.unit_id)=(?,?,?,?) AND u.current=1 AND u.eligible_after_ms<=${nowMs}
  AND (g.mode='full' OR (g.mode='transcripts_only' AND u.stage='transcript_extraction'))
  AND d.claim_generation>0 AND g.lease_expires_ms>${nowMs} AND d.claim_expires_ms>${nowMs} AND g.expires_ms>${nowMs}
  AND g.used_attempts<g.max_attempts AND u.token_bound<=g.max_tokens-g.reserved_tokens AND u.token_bound<=u.context_limit
  AND NOT EXISTS(SELECT 1 FROM ai_runtime_route_blocks z WHERE
    (z.owner_id,z.connection_id)=(w.owner_id,c.id)
    AND (z.cooldown_until_ms>${nowMs} OR z.quota_until_ms>${nowMs}))
  AND NOT EXISTS(SELECT 1 FROM ai_runtime_invalid_credentials z WHERE
    (z.owner_id,z.connection_id,z.credential_revision)=(w.owner_id,c.id,c.credential_revision))
  AND NOT EXISTS(SELECT 1 FROM ai_runtime_attempts done WHERE
    (done.workspace_id,done.stage,done.unit_id)=(u.workspace_id,u.stage,u.unit_id) AND done.status='checkpointed')
  AND NOT EXISTS(SELECT 1 FROM ai_runtime_attempts previous WHERE
    (previous.workspace_id,previous.run_id,previous.stage,previous.unit_id)=(u.workspace_id,u.run_id,u.stage,u.unit_id)
    AND previous.position>=u.position)
  AND NOT EXISTS(SELECT 1 FROM ai_runtime_work_holds wh WHERE (wh.workspace_id,wh.stage,wh.unit_id)=(u.workspace_id,u.stage,u.unit_id))
  AND (SELECT count(*) FROM (${sources})) BETWEEN 1 AND 128
  AND EXISTS(SELECT 1 FROM (${sources}) s WHERE s.is_primary=1)
  AND NOT EXISTS(SELECT 1 FROM (${sources}) s WHERE s.revision IS NOT s.head_revision OR min(length(trim(s.kind)),length(trim(s.source_id)),length(trim(s.revision)))=0
    OR json_type(s.classes_json)!='array' OR json_array_length(s.classes_json)=0
    OR EXISTS(SELECT 1 FROM json_each(s.classes_json) j WHERE j.type!='text' OR length(trim(j.value))=0 OR
        NOT EXISTS(SELECT 1 FROM json_each(a.allowed_classes_json) k WHERE k.type='text' AND k.value=j.value))
    OR EXISTS(SELECT 1 FROM ai_runtime_source_holds h WHERE
        (h.workspace_id,h.kind,h.source_id,h.revision)=(s.workspace_id,s.kind,s.source_id,s.revision)))
  AND json_type(a.allowed_classes_json)='array'`;

// verify must be trusted Worker code: validate verified job/lease with the same D instance's
// checkForReservation and F's ordered eligibility/manifest checks, never a runner-supplied boolean.
// It executes outside SQL on an immutable-in-storage snapshot. Until those real integrations have
// been independently verified, do not connect this persistence-only primitive to ANY outbound call.
export async function reserveRuntimeHold(
  control: Pick<Db, "tx">,
  unit: RuntimeUnitKey,
  verify: (facts: Readonly<RuntimeProjection>) => { expiresAt: number } | null,
): Promise<{ state: "held"; attemptId: string; fence: RuntimeAttemptFence } | { state: "denied" }> {
  const args = [unit.workspaceId, unit.runId, unit.stage, unit.unitId] as const;
  const [[row] = []] = await control.tx([{ sql: projection, args }], undefined, "read");
  const original = row?.snapshot;
  if (typeof original !== "string") return { state: "denied" };
  const facts = JSON.parse(original) as RuntimeProjection;
  const verified = verify(structuredClone(facts));
  if (!verified || !Number.isSafeInteger(verified.expiresAt) || verified.expiresAt <= 0) return { state: "denied" };
  const attemptId = crypto.randomUUID();
  try {
    await control.tx(
      [
        {
          sql: `INSERT INTO ai_runtime_attempts(attempt_id,workspace_id,run_id,stage,unit_id,manifest_id,position,
            connection_id,credential_revision,token_bound,status,preset_id,preset_revision,connection_revision,approval_revision,
            dispatch_generation,claim_generation)
          SELECT ?,u.workspace_id,u.run_id,u.stage,u.unit_id,u.manifest_id,u.position,u.connection_id,u.credential_revision,
            u.token_bound,'reserved',u.preset_id,u.preset_revision,u.connection_revision,u.approval_revision,d.dispatch_generation,d.claim_generation
          FROM ai_runtime_units u JOIN ai_runtime_dispatches d ON d.run_id=u.run_id
          WHERE (u.workspace_id,u.run_id,u.stage,u.unit_id)=(?,?,?,?)`,
          args: [attemptId, ...args],
        },
        {
          sql: `INSERT INTO ai_runtime_attempt_evidence(attempt_id,owner_id,provider,billing,primary_keys_json)
            SELECT ?,?,?, 'known_nonbillable', json_group_array(json_array(kind,source_id,revision)) FROM
              (SELECT kind,source_id,revision FROM ai_runtime_unit_sources
               WHERE (workspace_id,run_id,stage,unit_id)=(?,?,?,?) AND is_primary=1 ORDER BY kind,source_id,revision)`,
          args: [attemptId, facts.ownerId, facts.provider, ...args],
        },
        {
          sql: `INSERT INTO ai_runtime_work_holds SELECT workspace_id,stage,unit_id,attempt_id
          FROM ai_runtime_attempts WHERE attempt_id=?`,
          args: [attemptId],
        },
        {
          sql: `INSERT INTO ai_runtime_source_holds SELECT workspace_id,kind,source_id,revision,?
          FROM ai_runtime_unit_sources WHERE (workspace_id,run_id,stage,unit_id)=(?,?,?,?) AND is_primary=1`,
          args: [attemptId, ...args],
        },
        {
          sql: `UPDATE ai_runtime_grants SET used_attempts=used_attempts+1,
          reserved_tokens=reserved_tokens+(SELECT token_bound FROM ai_runtime_attempts WHERE attempt_id=?)
          WHERE (workspace_id,run_id)=(?,?)`,
          args: [attemptId, args[0], args[1]],
        },
      ],
      { sql: `(${projection})=? AND ${nowMs}<?`, args: [...args, original, verified.expiresAt] },
    );
  } catch (err) {
    if (err instanceof DbError && err.guard) return { state: "denied" };
    // A lost commit response is indeterminate, not permission to clear holds or retry elsewhere.
    throw err;
  }
  return {
    state: "held",
    attemptId,
    fence: {
      ownerId: facts.ownerId,
      workspaceId: facts.workspaceId,
      runId: facts.runId,
      stage: facts.stage,
      unitId: facts.unitId,
      attemptId,
      manifestId: facts.manifestId,
      dispatchGeneration: facts.dispatchGeneration,
      claimGeneration: facts.claimGeneration,
    },
  };
}
