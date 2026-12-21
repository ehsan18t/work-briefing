// Worker Control DB only. These internal transitions do not launch a workflow, resolve a source,
// approve an account, or authorize a send. No service or browser routes are installed.
import type { GrantRecord, GrantRoute } from "./ai_grants.ts";
import { type Db, DbError, type Stmt } from "./db.ts";
export const dbNow = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
type Principal = { ownerId: string; workspaceId: string };
type PrepareResult = {
  sourceRevision: string;
  metadataRevision: string;
  renderDigest: string;
  authorityGeneration: number;
  authorityValidUntilMs: number;
  expiresMs: number;
  settingsRevision: number;
  target: { stage: string; source_id: string; preset_override_id?: string };
  presetId: string | null;
  presetRevision: number | null;
  approvedConnectionIds: string[];
  approvedDataClasses: string[];
  paid: false;
  frozenDigest: string;
  guard: Stmt;
  mark: Stmt;
};
export type HostedConsentPort = {
  prepareConsumption(p: Principal, consentId: string, runId: string): Promise<PrepareResult>;
};
export const installSnapshot = (
  w: string,
) => `SELECT json_array(generation,repo,repository_id,release_id,tag,commit_sha,release_digest,audience,max_attempts,max_tokens,valid_until_ms)
  FROM ai_hosted_installations WHERE workspace_id=${w} AND valid_until_ms>${dbNow}`;
const routeSnapshot = (
  owner: string,
  preset: string,
  rev: string,
  ids: string,
) => `SELECT json_group_array(json(j)) FROM (
  SELECT json_object('ordinal',row_number() OVER(ORDER BY r.position)-1,'position',r.position,'connectionId',c.id,'connectionRevision',c.revision,'credentialRevision',c.credential_revision,
  'authorizationGeneration',c.authorization_generation,'provider',c.provider,'protocol',c.protocol,'model',c.model,'accountId',c.account_id,
  'poolPolicyId',a.pool_policy_id,'budgetPolicyId',a.budget_policy_id,'dataPolicyId',a.data_policy_id,'maxSpendMicros',0,
  'approvalRevision',a.revision,'classes',json(a.allowed_classes_json)) j
  FROM ai_presets p JOIN ai_preset_routes r ON (p.user_id,p.id)=(r.user_id,r.preset_id)
  JOIN ai_connections c ON (c.user_id,c.id)=(r.user_id,r.connection_id) AND c.enabled=1 AND c.deleted=0
  JOIN ai_credentials k ON (k.user_id,k.connection_id,k.credential_revision)=(c.user_id,c.id,c.credential_revision)
  JOIN ai_runtime_approvals a ON (a.owner_id,a.connection_id,a.connection_revision,a.credential_revision,a.connection_generation)=
  (c.user_id,c.id,c.revision,c.credential_revision,c.authorization_generation) AND a.active=1 AND a.billing='known_nonbillable'
  WHERE p.user_id=${owner} AND p.id=${preset} AND p.revision=${rev} AND p.deleted=0 AND c.id IN(SELECT value FROM json_each(${ids}))
  ORDER BY r.position)`;
type Install = [number, string, string, string, string, string, string, string, number, number, number];
type RouteMeta = GrantRoute & { ordinal: number; position: number; classes: string[] };

/** Code-owned SQL expressions only. Inside the authoritative reservation transaction, match
 * one dense route ordinal to the exact saved route, not its current preset position. Omit
 * ordinal only when checking whether there is anything eligible (not a send authorization).
 * This is not an account, source revision, render, lease, attempt-limit or spending guard. */
export function frozenRouteEligible(intent: string, ordinal?: string) {
  const get = (key: string) => `json_extract(f.value,'$.${key}')`;
  return `EXISTS(SELECT 1 FROM json_each(${intent}.routes_snapshot) f
    JOIN ai_connections c ON (c.user_id,c.id)=(${intent}.owner_id,${get("connectionId")})
    JOIN ai_credentials k ON (k.user_id,k.connection_id,k.credential_revision)=(c.user_id,c.id,c.credential_revision)
    JOIN ai_runtime_approvals a ON (a.owner_id,a.connection_id,a.connection_revision,a.credential_revision,a.connection_generation)=
      (c.user_id,c.id,c.revision,c.credential_revision,c.authorization_generation)
    WHERE f.type='object' AND f.key=${get("ordinal")} ${ordinal === undefined ? "" : `AND f.key=(${ordinal})`}
      AND ${get("position")}>=0 AND c.enabled=1 AND c.deleted=0 AND a.active=1 AND a.billing='known_nonbillable'
      AND c.revision=${get("connectionRevision")} AND c.credential_revision=${get("credentialRevision")}
      AND c.authorization_generation=${get("authorizationGeneration")} AND c.provider=${get("provider")} AND c.protocol=${get("protocol")}
      AND c.model=${get("model")} AND c.account_id IS ${get("accountId")}
      AND a.revision=${get("approvalRevision")} AND a.pool_policy_id=${get("poolPolicyId")}
      AND a.data_policy_id=${get("dataPolicyId")} AND a.budget_policy_id=${get("budgetPolicyId")}
      AND json(a.allowed_classes_json)=${get("classes")} AND ${get("maxSpendMicros")}=0
      AND NOT EXISTS(SELECT 1 FROM ai_runtime_route_blocks b WHERE (b.owner_id,b.connection_id)=(c.user_id,c.id)
        AND (b.cooldown_until_ms>${dbNow} OR b.quota_until_ms>${dbNow}))
      AND NOT EXISTS(SELECT 1 FROM ai_runtime_invalid_credentials k WHERE
        (k.owner_id,k.connection_id,k.credential_revision)=(c.user_id,c.id,c.credential_revision)))`;
}
const hash = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const label = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 512 && s.trim() === s;
function liveInstall(i: Install) {
  try {
    const u = new URL(i[7]);
    return (
      i.length === 11 &&
      /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(i[1]) &&
      [i[2], i[3]].every((x) => /^[1-9]\d{0,15}$/.test(x)) &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(i[4]) &&
      !i[4].includes("..") &&
      i[4] !== "HEAD" &&
      !i[4].endsWith(".") &&
      !i[4].endsWith(".lock") &&
      /^[0-9a-f]{40}$/.test(i[5]) &&
      /^sha256:[a-f0-9]{64}$/.test(i[6]) &&
      u.protocol === "https:" &&
      `${u.origin}/ai/runner` === i[7]
    );
  } catch {
    return false;
  }
}
export async function queueHostedRun(db: Db, consents: HostedConsentPort, p: Principal, consentId: string) {
  const id = crypto.randomUUID();
  if (![consentId, p.ownerId, p.workspaceId].every(label)) return null;
  const lookup = async () => {
    const row = await db.one(
      "SELECT run_id,state FROM ai_hosted_intents WHERE (owner_id,workspace_id,consent_id)=(?,?,?)",
      [p.ownerId, p.workspaceId, consentId],
    );
    return typeof row?.run_id === "string" ? { runId: row.run_id, created: false } : null;
  };
  const prior = await lookup();
  if (prior) return prior;
  let c: PrepareResult;
  try {
    c = await consents.prepareConsumption(p, consentId, id);
  } catch {
    return lookup();
  }
  if (
    c.paid !== false ||
    c.target.stage !== "transcript_extraction" ||
    !label(c.target.source_id) ||
    !label(c.presetId) ||
    typeof c.presetRevision !== "number" ||
    c.presetRevision < 1 ||
    !c.approvedConnectionIds.length ||
    c.approvedConnectionIds.length > 64 ||
    new Set(c.approvedConnectionIds).size !== c.approvedConnectionIds.length ||
    !c.approvedConnectionIds.every(label) ||
    !["transcripts", "identity", "project_vocabulary"].every((x) => c.approvedDataClasses.includes(x)) ||
    !hash(c.frozenDigest) ||
    !hash(c.renderDigest) ||
    ![c.sourceRevision, c.metadataRevision].every(label)
  )
    return null;
  const ids = JSON.stringify(c.approvedConnectionIds);
  const proj = `SELECT json_array(w.authorization_generation,(${installSnapshot("w.workspace_id")}) || '',(${routeSnapshot("w.owner_id", "?", "?", "?")}) || '') AS snapshot
    FROM ai_runtime_workspaces w WHERE w.workspace_id=? AND w.owner_id=? AND w.enabled=1`;
  const args = [c.presetId, c.presetRevision, ids, p.workspaceId, p.ownerId];
  const row = await db.one(proj, args);
  if (typeof row?.snapshot !== "string") return null;
  const [auth, installRaw, routeRaw] = JSON.parse(row.snapshot) as [number, string | null, string];
  if (!installRaw) return null;
  const installed = JSON.parse(installRaw) as Install,
    routes = JSON.parse(routeRaw) as RouteMeta[];
  if (
    !liveInstall(installed) ||
    routes.length !== c.approvedConnectionIds.length ||
    !routes.every(
      (r, i) =>
        r.ordinal === i &&
        r.connectionId === c.approvedConnectionIds[i] &&
        Array.isArray(r.classes) &&
        c.approvedDataClasses.every((k) => r.classes.includes(k)),
    )
  )
    return null;
  const ref = `refs/tags/${installed[4]}`;
  const expiresAt = Math.min(c.authorityValidUntilMs, installed[10], Date.now() + 15 * 60_000);
  const selection: GrantRecord["selection"] = {
    expiresAt,
    job: {
      issuer: "https://token.actions.githubusercontent.com",
      audience: installed[7],
      repositoryId: installed[2],
      workflowRef: `${installed[1]}/.github/workflows/hosted-ai.yml@${ref}`,
      workflowSha: installed[5],
      ref,
      event: "workflow_dispatch",
      releaseDigest: installed[6],
    },
    stages: [
      {
        stage: "transcript_extraction",
        presetId: c.presetId,
        presetRevision: c.presetRevision,
        routes: routes.map((r) => ({
          connectionId: r.connectionId,
          connectionRevision: r.connectionRevision,
          credentialRevision: r.credentialRevision,
          authorizationGeneration: r.authorizationGeneration,
          provider: r.provider,
          protocol: r.protocol,
          model: r.model,
          poolPolicyId: r.poolPolicyId,
          budgetPolicyId: r.budgetPolicyId,
          dataPolicyId: r.dataPolicyId,
          maxSpendMicros: 0,
        })),
      },
    ],
  };
  try {
    await db.tx(
      [
        c.mark,
        {
          sql: "SELECT CASE WHEN EXISTS(SELECT 1 FROM ai_consent_previews WHERE (owner_id,workspace_id,consent_id,consumed_by_run,digest)=(?,?,?,?,?)) THEN 1 ELSE abs(-9223372036854775808) END",
          args: [p.ownerId, p.workspaceId, consentId, id, c.frozenDigest],
        },
        {
          sql: `UPDATE ai_hosted_intents SET state='expired',lease_hash=NULL WHERE workspace_id=? AND state='active' AND expires_ms<=${dbNow}`,
          args: [p.workspaceId],
        },
        {
          sql: `INSERT INTO ai_hosted_intents(run_id,consent_id,workspace_id,owner_id,state,authorization_generation,settings_revision,authority_generation,
         source_id,source_revision,metadata_revision,render_digest,recipe,consent_digest,override_id,preset_id,preset_revision,route_ids,required_classes,routes_snapshot,install_snapshot,
         selection_json,expires_ms,max_attempts,max_tokens)
         VALUES(?,?,?,?,'active',?,?,?,?,?,?,?,'transcript.extract.legacy-yaml:v1',?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            id,
            consentId,
            p.workspaceId,
            p.ownerId,
            auth,
            c.settingsRevision,
            c.authorityGeneration,
            c.target.source_id,
            c.sourceRevision,
            c.metadataRevision,
            c.renderDigest,
            c.frozenDigest,
            c.target.preset_override_id ?? null,
            c.presetId,
            c.presetRevision,
            ids,
            JSON.stringify(c.approvedDataClasses),
            routeRaw,
            installRaw,
            JSON.stringify(selection),
            expiresAt,
            installed[8],
            installed[9],
          ],
        },
      ],
      {
        sql: `(${c.guard.sql}) AND (${proj})=? AND ${dbNow}<? AND NOT EXISTS(SELECT 1 FROM ai_hosted_intents WHERE workspace_id=? AND state='active' AND expires_ms>${dbNow})`,
        args: [...(c.guard.args ?? []), ...args, row.snapshot, Math.min(expiresAt, c.expiresMs), p.workspaceId],
      },
    );
  } catch (e) {
    const existing = await lookup();
    if (existing || (e instanceof DbError && e.guard)) return existing;
    throw e;
  }
  return { runId: id, created: true };
}
export async function cancelHostedRun(db: Db, p: Principal, run: string) {
  const where = "(run_id,owner_id,workspace_id)=(?,?,?)";
  const args = [run, p.ownerId, p.workspaceId];
  const [rows] = await db.tx([
    {
      sql: `UPDATE ai_hosted_intents SET state='cancelled',lease_hash=NULL WHERE ${where} AND state IN ('active','cancelled') RETURNING run_id`,
      args,
    },
    {
      sql: `UPDATE ai_runtime_grants SET revoked=1 WHERE ${where} AND EXISTS(SELECT 1 FROM ai_hosted_intents WHERE ${where} AND state='cancelled')`,
      args: [...args, ...args],
    },
  ]);
  return !!rows?.length;
}
export async function invalidateHostedWorkspace(db: Db, p: Principal) {
  await db.tx(
    [
      {
        sql: "UPDATE ai_runtime_workspaces SET enabled=0,authorization_generation=authorization_generation+1 WHERE (workspace_id,owner_id)=(?,?)",
        args: [p.workspaceId, p.ownerId],
      },
      {
        sql: "UPDATE ai_hosted_intents SET state='cancelled',lease_hash=NULL WHERE (workspace_id,owner_id)=(?,?) AND state='active'",
        args: [p.workspaceId, p.ownerId],
      },
      {
        sql: "UPDATE ai_runtime_grants SET revoked=1 WHERE (workspace_id,owner_id)=(?,?)",
        args: [p.workspaceId, p.ownerId],
      },
    ],
    {
      sql: "EXISTS(SELECT 1 FROM ai_runtime_workspaces WHERE (workspace_id,owner_id)=(?,?) AND authorization_generation<9007199254740991)",
      args: [p.workspaceId, p.ownerId],
    },
  );
}
