// Privileged deployment adapter only. No user-selected endpoint, implicit delegation, HTTP
// management endpoint, ambient token fallback or global data classification.
import { type DispatchRelease, validHostedRelease } from "./ai_dispatch.ts";
import { fixedGithubKeySnapshot } from "./ai_github_identity.ts";
import {
  canRetireCancelledHostedSlot,
  hostedApply,
  readAccepted,
  retireCompletedHostedSlot,
} from "./ai_hosted_apply.ts";
import { uuid } from "./ai_runtime.ts";
import type { HostedInstallation } from "./ai_runtime_factory.ts";
import { sourcePublication } from "./ai_source_publication.ts";
import { transcriptReceiptStore } from "./ai_transcript_receipts.ts";
import { b64url, fromB64url, open, sha256 } from "./crypto.ts";
import { Db, type Row } from "./db.ts";
import { migrations } from "./migrations.gen.ts";

const ORIGIN = "https://work-briefing.ahsan-khan.workers.dev";
const nowSql = "(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const blocked = (): never => {
  throw Error("Hosted installation preflight did not pass");
};
const pos = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const label = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 128 &&
  v === v.trim() &&
  v.isWellFormed() &&
  !/[\p{Cc}\p{Cf}]/u.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/u.test(v);
const token = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9._-]{1,8192}$/u.test(v);
const encToken = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 12000 && /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{23,}$/u.test(v);
const url = (v: unknown): v is string =>
  typeof v === "string" && /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.turso\.io$/u.test(v);
const numericId = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]{0,15}$/u.test(v) && pos(Number(v));
const key = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]{43}$/u.test(v) && b64url(fromB64url(v)) === v;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: unknown, names: string) =>
  record(v) && Object.keys(v).sort().join(" ") === names.split(" ").sort().join(" ");

type Owner = HostedInstallation["principal"];
type Identity = Owner & { dbUrl: string; generation: number };
type Route = {
  id: string;
  approvalRevision: number;
  connectionRevision: number;
  credentialRevision: number;
  connectionGeneration: number;
  allowedClasses: string[];
  poolPolicy: string;
  dataPolicy: string;
  budgetPolicy: string;
  poolLabel: string;
  upstreamLabel: string;
  provider: string;
  protocol: string;
  model: string;
  accountId: string | null;
  termsEvidenceSha256: string;
};
type Evidence = Identity & {
  v: 1;
  origin: string;
  authorizationGeneration: number;
  workspaceTokenGeneration: number;
  controlUrl: string;
  controlTokenSha256: string;
  settingsKeySha256: string;
  receiptKeySha256: string;
  releaseProofSha256: string;
  delegationProofSha256: string;
  githubOwnerId: string;
  subject: string;
  release: DispatchRelease;
  validUntilMs: number;
  maxTokens: number;
  maxAttempts: number;
  githubDelegation: string;
  workspaceDelegation: string;
  delegationScope: "installation-one-repo-actions-write-contents-read-checks-read";
  dbScope: "single-workspace";
  subrequestLimit: number;
  routes: Route[];
};
const evidenceFields =
  "v ownerId workspaceId generation dbUrl origin authorizationGeneration workspaceTokenGeneration controlUrl controlTokenSha256 settingsKeySha256 receiptKeySha256 releaseProofSha256 delegationProofSha256 githubOwnerId subject release validUntilMs maxTokens maxAttempts githubDelegation workspaceDelegation delegationScope dbScope subrequestLimit routes";
function parse(raw: unknown): Evidence {
  if (typeof raw !== "string" || raw.length > 65536) return blocked();
  const x: unknown = JSON.parse(raw);
  if (
    !record(x) ||
    !exact(x, evidenceFields) ||
    x.v !== 1 ||
    !label(x.ownerId) ||
    !label(x.workspaceId) ||
    !url(x.dbUrl) ||
    !url(x.controlUrl) ||
    x.dbUrl === x.controlUrl ||
    x.origin !== ORIGIN ||
    !pos(x.generation) ||
    !pos(x.authorizationGeneration) ||
    !(x.workspaceTokenGeneration === 0 || pos(x.workspaceTokenGeneration)) ||
    !pos(x.validUntilMs) ||
    !numericId(x.githubOwnerId) ||
    !pos(x.maxAttempts) ||
    !pos(x.maxTokens) ||
    x.maxTokens > 1000000 ||
    !pos(x.subrequestLimit) ||
    x.subrequestLimit !== 50 ||
    x.maxAttempts > 2 ||
    ![
      x.controlTokenSha256,
      x.settingsKeySha256,
      x.receiptKeySha256,
      x.releaseProofSha256,
      x.delegationProofSha256,
    ].every(digest) ||
    !encToken(x.githubDelegation) ||
    !encToken(x.workspaceDelegation) ||
    x.githubDelegation === x.workspaceDelegation ||
    x.delegationScope !== "installation-one-repo-actions-write-contents-read-checks-read" ||
    x.dbScope !== "single-workspace"
  )
    return blocked();
  if (
    !record(x.release) ||
    !exact(x.release, "repo repositoryId tag releaseId commitSha releaseDigest") ||
    !validHostedRelease(x.release as DispatchRelease)
  )
    return blocked();
  const r = x.release as DispatchRelease;
  const [org, repo] = r.repo.split("/");
  if (x.subject !== `repo:${org}@${x.githubOwnerId}/${repo}@${r.repositoryId}:ref:refs/tags/${r.tag}`) return blocked();
  if (!Array.isArray(x.routes) || x.routes.length < 1 || x.routes.length > 64) return blocked();
  const seen = new Set();
  for (const t of x.routes) {
    if (
      !record(t) ||
      !exact(
        t,
        "id approvalRevision connectionRevision credentialRevision connectionGeneration allowedClasses poolPolicy dataPolicy budgetPolicy poolLabel upstreamLabel provider protocol model accountId termsEvidenceSha256",
      ) ||
      ![
        t.id,
        t.poolPolicy,
        t.dataPolicy,
        t.budgetPolicy,
        t.poolLabel,
        t.upstreamLabel,
        t.provider,
        t.protocol,
        t.model,
      ].every(label) ||
      ![t.approvalRevision, t.connectionRevision, t.credentialRevision, t.connectionGeneration].every(pos) ||
      !Array.isArray(t.allowedClasses) ||
      t.allowedClasses.length < 1 ||
      t.allowedClasses.length > 8 ||
      new Set(t.allowedClasses).size !== t.allowedClasses.length ||
      !t.allowedClasses.includes("transcripts") ||
      t.allowedClasses.some(
        (k) =>
          !["transcripts", "identity", "project_vocabulary", "mail", "chat", "calendar", "notes", "history"].includes(
            k,
          ),
      ) ||
      !(t.accountId === null || label(t.accountId)) ||
      !digest(t.termsEvidenceSha256) ||
      seen.has(t.id)
    )
      return blocked();
    seen.add(t.id);
  }
  return x as Evidence;
}
// The ciphertext purpose binds both destinations and identity. A scoped token for one repo,
// workspace or previous generation cannot be swapped for a different delegation.
export function delegationPurpose(e: Identity & { release: DispatchRelease }, kind: "github" | "workspace") {
  return JSON.stringify([
    "wb-hosted-delegation",
    1,
    kind,
    e.ownerId,
    e.workspaceId,
    e.generation,
    e.dbUrl,
    e.release.repo,
    e.release.repositoryId,
    e.release.releaseId,
    e.release.commitSha,
  ]);
}
function schema(kind: "workspace" | "control") {
  // A version alone does not prove the correct migration was applied.
  const list = migrations[kind];
  const fences =
    kind === "workspace"
      ? [
          "ai_hosted_enroll_drain",
          "ai_hosted_slot_excludes_active",
          "ai_hosted_excludes_legacy_insert",
          "ai_hosted_excludes_legacy_update",
        ]
      : [
          "ai_hosted_directory_update",
          "ai_hosted_directory_insert",
          "ai_hosted_directory_delete",
          "ai_hosted_directory_unique_owner",
          "ai_hosted_policy_no_update",
          "ai_hosted_policy_rotation_fence",
          "ai_hosted_policy_no_delete",
          "ai_hosted_policy_no_replace",
          "ai_hosted_attested_generation",
          "ai_hosted_attested_workspace_generation",
          "ai_apply_fence_ai_hosted_installations_update",
        ];
  return `(SELECT COUNT(*) FROM sqlite_schema WHERE type='trigger' AND name IN (${fences.map((x) => `'${x}'`).join(",")}))=${fences.length} AND (SELECT COUNT(*) FROM _migrations)=${list.length} AND (SELECT COUNT(*) FROM _migrations WHERE (version,name) IN (${list.map((m) => `(${m.version},'${m.name.replaceAll("'", "''")}')`).join(",")}))=${list.length}`;
}
const routeSql = `SELECT json_group_array(j.value) FROM json_each(e.evidence_json,'$.routes') j
  JOIN ai_connections k ON k.user_id=e.owner_id AND k.id=json_extract(j.value,'$.id') AND k.enabled=1 AND k.deleted=0
  JOIN ai_credentials v ON (v.user_id,v.connection_id,v.credential_revision,v.key_version)=(k.user_id,k.id,k.credential_revision,1)
  JOIN ai_runtime_approvals a ON (a.owner_id,a.connection_id,a.connection_revision,a.credential_revision,a.connection_generation)=(k.user_id,k.id,k.revision,k.credential_revision,k.authorization_generation)
  JOIN ai_hosted_route_bounds b ON (b.owner_id,b.connection_id,b.approval_revision)=(a.owner_id,a.connection_id,a.revision)
 WHERE a.active=1 AND k.provider<>'opencode_console' AND a.billing='known_nonbillable' AND b.terms_permit=1 AND b.valid_until_ms>${nowSql}
 AND (k.revision,k.credential_revision,k.authorization_generation)=(json_extract(j.value,'$.connectionRevision'),json_extract(j.value,'$.credentialRevision'),json_extract(j.value,'$.connectionGeneration'))
 AND json(a.allowed_classes_json)=json(json_extract(j.value,'$.allowedClasses'))
 AND (a.revision,a.pool_policy_id,a.data_policy_id,a.budget_policy_id)=(json_extract(j.value,'$.approvalRevision'),json_extract(j.value,'$.poolPolicy'),json_extract(j.value,'$.dataPolicy'),json_extract(j.value,'$.budgetPolicy'))
 AND (k.provider,k.protocol,k.model)=(json_extract(j.value,'$.provider'),json_extract(j.value,'$.protocol'),json_extract(j.value,'$.model')) AND k.account_id IS json_extract(j.value,'$.accountId')`;
const uniqueDirectory = `NOT EXISTS(SELECT 1 FROM users z WHERE z.id<>u.id AND (
 NOT (z.db_url GLOB 'https://*.turso.io' OR z.db_url GLOB 'libsql://*.turso.io')
 OR substr(z.db_url,instr(z.db_url,'://')+3) GLOB '*[^a-z0-9.-]*' OR instr(substr(z.db_url,instr(z.db_url,'://')+3),'..')>0
 OR lower(z.db_name)=lower(u.db_name) OR replace(z.db_url,'libsql://','https://')=u.db_url))`;
const ownerEvidence = `FROM ai_hosted_installation_policy e JOIN users u ON u.id=e.owner_id
 JOIN ai_runtime_workspaces w ON (w.owner_id,w.workspace_id)=(e.owner_id,e.workspace_id)`;
const ownerMatches = `e.digest=? AND (e.owner_id,e.workspace_id,e.generation)=(json_extract(e.evidence_json,'$.ownerId'),json_extract(e.evidence_json,'$.workspaceId'),json_extract(e.evidence_json,'$.generation'))
 AND u.db_url=json_extract(e.evidence_json,'$.dbUrl') AND ${uniqueDirectory}
 AND COALESCE((SELECT r.generation FROM ai_hosted_database_rotation r WHERE r.owner_id=e.owner_id AND r.pending=0),0)=json_extract(e.evidence_json,'$.workspaceTokenGeneration')
 AND NOT EXISTS(SELECT 1 FROM ai_hosted_database_rotation r WHERE r.owner_id=e.owner_id AND r.pending=1)`;
const matches = `${ownerEvidence} JOIN ai_hosted_installations n ON (n.workspace_id,n.generation)=(e.workspace_id,e.generation)
 WHERE ${ownerMatches} AND w.enabled=1 AND w.authorization_generation=json_extract(e.evidence_json,'$.authorizationGeneration')
 AND (SELECT COUNT(*) FROM ai_runtime_workspaces WHERE owner_id=e.owner_id AND enabled=1)=1
 AND n.valid_until_ms>${nowSql} AND (n.repo,n.repository_id,n.release_id,n.tag,n.commit_sha,n.release_digest,n.audience,n.valid_until_ms,n.max_attempts,n.max_tokens)=(
 json_extract(e.evidence_json,'$.release.repo'),json_extract(e.evidence_json,'$.release.repositoryId'),json_extract(e.evidence_json,'$.release.releaseId'),json_extract(e.evidence_json,'$.release.tag'),json_extract(e.evidence_json,'$.release.commitSha'),json_extract(e.evidence_json,'$.release.releaseDigest'),json_extract(e.evidence_json,'$.origin')||'/ai/runner',json_extract(e.evidence_json,'$.validUntilMs'),json_extract(e.evidence_json,'$.maxAttempts'),json_extract(e.evidence_json,'$.maxTokens'))`;
const active = "EXISTS(SELECT 1 FROM ai_hosted_installation_activations z WHERE z.digest=e.digest)";
const quiet = `NOT EXISTS(SELECT 1 FROM ai_hosted_intents i WHERE i.workspace_id=e.workspace_id AND i.state='active')
 AND NOT EXISTS(SELECT 1 FROM ai_runtime_work_holds h WHERE h.workspace_id=e.workspace_id)
 AND NOT EXISTS(SELECT 1 FROM ai_runtime_source_holds h WHERE h.workspace_id=e.workspace_id)
 AND NOT EXISTS(SELECT 1 FROM ai_runtime_attempts a WHERE a.workspace_id=e.workspace_id AND a.status IN ('reserved','uncertain','accepted'))
 AND NOT EXISTS(SELECT 1 FROM ai_runtime_grants g WHERE g.workspace_id=e.workspace_id AND g.revoked=0 AND g.expires_ms>${nowSql})
 AND NOT EXISTS(SELECT 1 FROM ai_hosted_apply_permits a JOIN ai_hosted_intents i USING(run_id) WHERE i.workspace_id=e.workspace_id AND a.state='pending')`;
type Ports = { db: (url: string, token: string) => Db; fetcher: typeof fetch };
const production: Ports = { db: (u, t) => new Db(u, t), fetcher: (i, o) => fetch(i, o) };
const issuer = fixedGithubKeySnapshot({ fetcher: (i, o) => fetch(i, o) });
function controlDb(env: Env, ports: Ports) {
  const t = env.AI_HOSTED_CONTROL_TOKEN;
  if (
    env.APP_URL !== ORIGIN ||
    !url(env.CONTROL_DB_URL) ||
    !token(t) ||
    !digest(env.AI_HOSTED_INSTALLATION_SHA256) ||
    t === env.TURSO_GROUP_TOKEN ||
    t === env.TURSO_PLATFORM_TOKEN
  )
    return blocked();
  return ports.db(env.CONTROL_DB_URL, t);
}
async function pinnedEvidence(env: Env, ports: Ports, mode: "stage" | "live" | "historic") {
  const db = controlDb(env, ports),
    pin = env.AI_HOSTED_INSTALLATION_SHA256;
  if (!digest(pin) || !token(env.AI_HOSTED_CONTROL_TOKEN)) return blocked();
  const row = await db.one(
    mode === "historic"
      ? `SELECT e.evidence_json ${ownerEvidence} WHERE ${ownerMatches} AND ${schema("control")} AND ${active}`
      : `SELECT e.evidence_json,(${routeSql}) AS eligible ${matches} AND ${schema("control")} AND ${mode === "stage" ? quiet : active}`,
    [pin],
  );
  const raw = row?.evidence_json;
  if (!row || typeof raw !== "string" || (await sha256(raw)) !== pin) return blocked();
  const e = parse(raw);
  if (
    e.controlUrl !== env.CONTROL_DB_URL ||
    (mode !== "historic" && e.validUntilMs <= Date.now()) ||
    (await sha256(env.AI_HOSTED_CONTROL_TOKEN)) !== e.controlTokenSha256
  )
    return blocked();
  const eligible = mode === "historic" ? [] : eligibleRoutes(row);
  if (mode === "stage" && !eligible.length) return blocked();
  return { db, e, pin, eligible };
}
function eligibleRoutes(row: Row) {
  const x: unknown = JSON.parse(String(row.eligible));
  if (!Array.isArray(x) || x.length > 64) return blocked();
  return x.map((q): Route => (typeof q === "string" ? JSON.parse(q) : q));
}
// Owner source publication needs the database delegation, never GitHub, provider, or receipt keys.
async function scoped(env: Env, ports: Ports, mode: "stage" | "live" | "historic") {
  const { db, e, pin, eligible } = await pinnedEvidence(env, ports, mode);
  const wrapper = env.AI_HOSTED_DELEGATION_KEY_V1;
  if (
    !key(wrapper) ||
    [env.APP_KEY, env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY, env.AI_HOSTED_RECEIPT_KEY_V1].some(
      (x) => x && key(x) && x === wrapper,
    ) ||
    (env.APP_KEY && b64url(fromB64url(env.APP_KEY)) === wrapper)
  )
    return blocked();
  const tenant = await open(wrapper, delegationPurpose(e, "workspace"), e.workspaceDelegation);
  if (!token(tenant) || [env.AI_HOSTED_CONTROL_TOKEN, env.TURSO_GROUP_TOKEN, env.TURSO_PLATFORM_TOKEN].includes(tenant))
    return blocked();
  const ws = ports.db(e.dbUrl, tenant),
    principal = { ownerId: e.ownerId, workspaceId: e.workspaceId };
  const identity = { ...principal, dbUrl: e.dbUrl, generation: e.generation, controlDb: db, workspaceDb: ws };
  return { db, e, pin, eligible, ws, principal, identity, wrapper, tenant };
}
async function enrolled(ws: Db, e: Owner) {
  return (
    (
      await ws.one(
        `SELECT 1 AS ok FROM ai_hosted_workspace_enrollment WHERE singleton=1 AND owner_id=? AND workspace_id=? AND ${schema("workspace")}`,
        [e.ownerId, e.workspaceId],
      )
    )?.ok === 1
  );
}
async function reader(env: Env, ports: Ports, stage: boolean) {
  const { db, e, pin, eligible, ws, principal, identity, wrapper, tenant } = await scoped(
    env,
    ports,
    stage ? "stage" : "live",
  );
  const settings = env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY,
    receipt = env.AI_HOSTED_RECEIPT_KEY_V1;
  if (
    !key(settings) ||
    !key(receipt) ||
    new Set([settings, receipt, wrapper, env.APP_KEY ? b64url(fromB64url(env.APP_KEY)) : undefined]).size !== 4 ||
    (await sha256(settings)) !== e.settingsKeySha256 ||
    (await sha256(receipt)) !== e.receiptKeySha256
  )
    return blocked();
  const [github, signer] = await Promise.all([
    open(wrapper, delegationPurpose(e, "github"), e.githubDelegation),
    crypto.subtle.importKey(
      "raw",
      fromB64url(receipt) as Uint8Array<ArrayBuffer>,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    ),
  ]);
  if (
    !token(github) ||
    !github.startsWith("ghs_") ||
    github.length > 1024 ||
    [tenant, env.AI_HOSTED_CONTROL_TOKEN, env.TURSO_GROUP_TOKEN, env.TURSO_PLATFORM_TOKEN].includes(github)
  )
    return blocked();
  const ok = (p: Owner) => p?.ownerId === e.ownerId && p.workspaceId === e.workspaceId && Date.now() < e.validUntilMs;
  const sameRelease = (r: DispatchRelease) =>
    Object.entries(e.release).every(([k, v]) => r[k as keyof DispatchRelease] === v);
  const published = sourcePublication(
    env,
    async () => (Date.now() < e.validUntilMs ? identity : null),
    (u, o) => ports.fetcher(u, o),
  );
  const install: HostedInstallation & { currentSource: typeof published.current } = {
    enrollment: "hosted-transcript-v1",
    origin: ORIGIN,
    principal,
    control: db,
    installationGeneration: e.generation,
    release: e.release,
    githubOwnerId: e.githubOwnerId,
    subject: e.subject,
    subrequestLimit: e.subrequestLimit,
    workspace: async (p) => (ok(p) ? { ...principal, db: ws } : null),
    source: published.source,
    currentSource: published.current,
    keySnapshot: ports === production ? issuer : fixedGithubKeySnapshot({ fetcher: ports.fetcher }),
    githubToken: async (p, r) => (ok(p) && sameRelease(r) ? github : null),
    github: (u, o) => ports.fetcher(u, o),
    provider: (u, o) => ports.fetcher(u, o),
    credentialKeyVersion: 1,
    credentialKey: (v) => (v === 1 ? settings : null),
    signingVersion: 1,
    signingKey: async (v) => (v === 1 ? signer : null),
    terms: async (p, id, rev) => {
      const r = ok(p) && eligible.find((t) => t.id === id && t.approvalRevision === rev);
      return r ? { poolLabel: r.poolLabel, upstreamLabel: r.upstreamLabel } : null;
    },
  };
  return { install, identity, ws, db, e, pin };
}
/** The only HTTP wiring uses the real dedicated reader. Ports are trusted code, not bindings
 * supplied by a request. No provider/GitHub/source operation is part of installation lookup. */
export async function readHostedInstallationIdentity(env: Env, ports: Ports = production) {
  if (env.AI_HOSTED_RUNTIME !== "enabled") return null;
  try {
    const c = await scoped(env, ports, "live");
    return (await enrolled(c.ws, c.e)) ? c.identity : null;
  } catch {
    return null;
  }
}
export async function readHostedInstallation(env: Env, ports: Ports = production): Promise<HostedInstallation | null> {
  if (env.AI_HOSTED_RUNTIME !== "enabled") return null;
  try {
    const c = await reader(env, ports, false);
    return (await enrolled(c.ws, c.e)) ? c.install : null;
  } catch {
    return null;
  }
}
const wsQuiet = `NOT EXISTS(SELECT 1 FROM runs WHERE state IN ('queued','dispatched','running')) AND NOT EXISTS(SELECT 1 FROM ai_hosted_workspace_slot)`;
/** Narrow first enrollment ONLY; never a public API or a release/route/provenance approver.
 * A lost workspace commit may leave legacy AI fenced. Never remove that fence or retry a run
 * as a recovery shortcut; re-read both stores and repeat validate/apply with the same pin. */
export async function operatorInstallation(env: Env, mode: "validate" | "apply", ports: Ports = production) {
  if (mode !== "validate" && mode !== "apply") return blocked();
  if (env.AI_HOSTED_RUNTIME !== "disabled") return blocked(); // Keep public runtime paused while activating.
  const { ws, db, e, pin } = await reader(env, ports, true);
  const ids = [e.ownerId, e.workspaceId];
  const noOther = "NOT EXISTS(SELECT 1 FROM ai_hosted_workspace_enrollment WHERE (owner_id,workspace_id)<>(?,?))";
  const guard = `${schema("workspace")} AND ${wsQuiet} AND ${noOther}`;
  if (!(await ws.one(`SELECT 1 AS ok WHERE ${guard}`, ids))) return blocked();
  if (mode === "validate") return { state: "validated" as const, generation: e.generation };
  await ws.tx(
    [
      {
        sql: "INSERT INTO ai_hosted_workspace_enrollment(singleton,owner_id,workspace_id) SELECT 1,?,? WHERE NOT EXISTS(SELECT 1 FROM ai_hosted_workspace_enrollment)",
        args: ids,
      },
    ],
    { sql: guard, args: ids },
  );
  if (
    !(await ws.one(
      `SELECT 1 FROM ai_hosted_workspace_enrollment WHERE singleton=1 AND owner_id=? AND workspace_id=? AND ${wsQuiet}`,
      ids,
    ))
  )
    return blocked();
  await db.tx([{ sql: "INSERT OR IGNORE INTO ai_hosted_installation_activations(digest) VALUES(?)", args: [pin] }], {
    sql: `EXISTS(SELECT 1 ${matches} AND ${schema("control")} AND ${quiet} AND json_array_length((${routeSql}))>0)`,
    args: [pin],
  });
  return { state: "enrolled_runtime_still_paused" as const, generation: e.generation };
}

// Deliberately operator-only and never returned as HostedInstallation. This keeps a real
// Workspace commit recoverable after a release/credential expiry without restoring send authority.
export async function operatorRecoverHostedReceipt(env: Env, run: string, ports: Ports = production) {
  if (env.AI_HOSTED_RUNTIME !== "disabled" || !uuid(run)) return blocked();
  const { db, ws, principal: p, e } = await scoped(env, ports, "historic");
  if (!(await enrolled(ws, p))) return blocked();
  const receipt = env.AI_HOSTED_RECEIPT_KEY_V1;
  if (!key(receipt) || (await sha256(receipt)) !== e.receiptKeySha256) return blocked();
  const signingKey = await crypto.subtle.importKey(
    "raw",
    fromB64url(receipt) as Uint8Array<ArrayBuffer>,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const { release: r } = e;
  const snapshot = JSON.stringify([
    e.generation,
    r.repo,
    r.repositoryId,
    r.releaseId,
    r.tag,
    r.commitSha,
    r.releaseDigest,
    `${ORIGIN}/ai/runner`,
    e.maxAttempts,
    e.maxTokens,
    e.validUntilMs,
  ]);
  const args = [p.ownerId, p.workspaceId, run, e.authorizationGeneration, snapshot];
  const intent = "(i.owner_id,i.workspace_id,i.run_id,i.authorization_generation,i.install_snapshot)=(?,?,?,?,?)";
  const rows = await db.all(
    `SELECT a.attempt_id FROM ai_hosted_intents i JOIN ai_runtime_attempts a USING(run_id,workspace_id)
    JOIN ai_hosted_apply_permits ap USING(run_id,attempt_id)
    WHERE ${intent} AND a.stage='transcript_extraction' AND a.status IN ('accepted','checkpointed') LIMIT 2`,
    args,
  );
  const attempt = rows[0]?.attempt_id;
  if (rows.length !== 1 || typeof attempt !== "string") return blocked();
  const store = transcriptReceiptStore({
    accepted: (w, id) => (w === p.workspaceId && id === attempt ? readAccepted(db, w, id) : Promise.resolve(null)),
    workspace: async (o, w) => (o === p.ownerId && w === p.workspaceId ? ws : null),
    validate: async () => null,
    withApplyPermit: async () => false,
    signingVersion: 1,
    key: async (v) => (v === 1 ? signingKey : null),
  });
  const apply = hostedApply(db, async (owner) =>
    owner.ownerId === p.ownerId && owner.workspaceId === p.workspaceId ? ws : null,
  );
  if (
    !(await apply.prove(
      p,
      run,
      attempt,
      store.readApplied,
      (a) => a.authorizationGeneration === e.authorizationGeneration && a.releaseDigest === r.releaseDigest,
    ))
  )
    return blocked();
  // Complete an already-proved terminal run only. No lost/uncertain provider attempt can be
  // discarded by this operation. A cancelled run retains its cancellation tombstone.
  await db.tx(
    [
      {
        sql: "UPDATE ai_hosted_intents SET state='done',lease_hash=NULL WHERE run_id=? AND state='expired'",
        args: [run],
      },
      { sql: "UPDATE ai_runtime_grants SET revoked=1 WHERE run_id=?", args: [run] },
    ],
    {
      sql: `EXISTS(SELECT 1 FROM ai_hosted_intents i JOIN ai_hosted_apply_permits ap USING(run_id)
    JOIN ai_runtime_attempts a USING(run_id,workspace_id,attempt_id) WHERE ${intent} AND a.attempt_id=?
    AND ap.state='proved' AND a.status='checkpointed' AND i.state IN ('done','cancelled','expired') AND i.lease_hash IS NULL
    AND NOT EXISTS (SELECT 1 FROM ai_runtime_attempts x WHERE x.run_id=i.run_id AND x.status IN ('reserved','uncertain','accepted'))
    AND NOT EXISTS (SELECT 1 FROM ai_runtime_work_holds h JOIN ai_runtime_attempts x USING(attempt_id) WHERE x.run_id=i.run_id)
    AND NOT EXISTS (SELECT 1 FROM ai_runtime_source_holds h JOIN ai_runtime_attempts x USING(attempt_id) WHERE x.run_id=i.run_id))`,
      args: [...args, attempt],
    },
  );
  if (!(await retireCompletedHostedSlot(db, p.ownerId, ws, run))) {
    const slot = await ws.one(
      "SELECT cancelled FROM ai_hosted_workspace_slot WHERE (owner_id,workspace_id,run_id)=(?,?,?)",
      [p.ownerId, p.workspaceId, run],
    );
    if (slot?.cancelled === 1 && (await canRetireCancelledHostedSlot(db, p, ws, run)))
      await ws.run(
        "DELETE FROM ai_hosted_workspace_slot WHERE (owner_id,workspace_id,run_id)=(?,?,?) AND cancelled=1",
        [p.ownerId, p.workspaceId, run],
      );
    if (
      await ws.one("SELECT 1 FROM ai_hosted_workspace_slot WHERE (owner_id,workspace_id,run_id)=(?,?,?)", [
        p.ownerId,
        p.workspaceId,
        run,
      ])
    )
      return blocked();
  }
  return { state: "verified_receipt_reconciled_runtime_still_paused" as const, generation: e.generation };
}
