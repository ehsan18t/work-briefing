// Worker-only SQL adaptation of the grant state machine. No HTTP entry point, launcher, sender,
// workspace credential or receipt issuer. nextSend stays null: only the real final reservation
// can project a verified source, eligible ordered route, live lease and independent caps at once.
import {
  aiGrants,
  type GrantControlFacts,
  type GrantControlStore,
  type GrantJobVerifier,
  type GrantRecord,
  type VerifiedGrantJob,
} from "./ai_grants.ts";
import { dbNow, frozenRouteEligible, installSnapshot } from "./ai_hosted_runs.ts";
import { b64url, sha256 } from "./crypto.ts";
import { type Db, DbError, type Stmt } from "./db.ts";

type Principal = { ownerId: string; workspaceId: string };
type Identity = Pick<VerifiedGrantJob, "githubRunId" | "githubAttempt">;
const projection = `SELECT json_object(
 'owner',i.owner_id,'workspace',i.workspace_id,'run',i.run_id,'auth',i.authorization_generation,
 'settings',i.settings_revision,'selection',i.selection_json,'attempts',i.max_attempts,'tokens',i.max_tokens,
 'leaseHash',i.lease_hash,'state',i.state,'anyRoute',${frozenRouteEligible("i")},
 'live',CASE WHEN i.state='active' AND w.enabled=1 AND w.owner_id=i.owner_id AND w.authorization_generation=i.authorization_generation
 AND h.generation=i.authority_generation AND h.valid_until_ms>${dbNow} AND i.expires_ms>${dbNow}
 AND (${installSnapshot("i.workspace_id")})=i.install_snapshot
 AND EXISTS(SELECT 1 FROM ai_consent_previews c WHERE
 (c.owner_id,c.workspace_id,c.consent_id,c.consumed_by_run,c.digest)=(i.owner_id,i.workspace_id,i.consent_id,i.run_id,i.consent_digest))
 THEN 1 ELSE 0 END,
 'grant',CASE WHEN g.run_id IS NOT NULL THEN json_array(g.workspace_id,g.owner_id,g.authorization_generation,g.dispatch_generation,g.revoked,g.selection_json,
 g.bound_repository_id,g.bound_github_run_id,g.bound_github_attempt,g.lease_generation,g.lease_expires_ms,g.settings_revision,g.mode,g.expires_ms,g.max_attempts,g.max_tokens) END,
 'dispatch',CASE WHEN d.run_id IS NOT NULL THEN json_array(d.repository_id,d.github_run_id,d.github_attempt,d.dispatch_generation,d.claim_generation,
 d.claim_expires_ms,CASE WHEN d.claim_expires_ms>${dbNow} THEN 1 ELSE 0 END) END
 ) snap FROM ai_hosted_intents i JOIN ai_runtime_workspaces w USING(workspace_id)
 LEFT JOIN ai_preview_authority_heads h ON (h.owner_id,h.workspace_id,h.source_id)=(i.owner_id,i.workspace_id,i.source_id)
 LEFT JOIN ai_runtime_grants g ON g.run_id=i.run_id LEFT JOIN ai_runtime_dispatches d ON d.run_id=g.run_id
 WHERE i.run_id=?`;
type Snapshot = {
  owner: string;
  workspace: string;
  run: string;
  auth: number;
  settings: number;
  selection: string;
  attempts: number;
  tokens: number;
  leaseHash: string | null;
  state: string;
  live: number;
  anyRoute: number;
  grant:
    | [
        string,
        string,
        number,
        number,
        number,
        string,
        string | null,
        string | null,
        number | null,
        number,
        number,
        number,
        string,
        number,
        number,
        number,
      ]
    | null;
  dispatch: [string, string, number, number, number, number, number] | null;
};
function read(s: Snapshot, newClaim = false) {
  const selection = JSON.parse(s.selection) as GrantRecord["selection"];
  const fence = {
    ownerId: s.owner,
    workspaceId: s.workspace,
    appRunId: s.run,
    authorizationGeneration: s.auth,
    dispatchGeneration: 1,
  };
  const g = s.grant,
    d = s.dispatch;
  const prior: GrantRecord | null = g
    ? {
        fence: { ...fence, workspaceId: g[0], ownerId: g[1], authorizationGeneration: g[2], dispatchGeneration: g[3] },
        selection: JSON.parse(g[5]) as GrantRecord["selection"],
        dispatch: g[7] !== null && g[8] !== null ? { githubRunId: g[7], githubAttempt: g[8] } : null,
        claimed: g[9] > 0 ? { generation: g[9], expiresAt: g[10] } : null,
        revoked: g[4] !== 0,
      }
    : null;
  const consistent =
    s.live === 1 &&
    (!newClaim || s.anyRoute === 1) &&
    (!g ||
      (g[0] === s.workspace &&
        g[1] === s.owner &&
        g[2] === s.auth &&
        g[3] === 1 &&
        g[4] === 0 &&
        g[5] === s.selection &&
        (g[6] === null || g[6] === selection.job.repositoryId) &&
        g[11] === s.settings &&
        g[12] === "transcripts_only" &&
        g[13] === selection.expiresAt &&
        g[14] === s.attempts &&
        g[15] === s.tokens)) &&
    (!d || (d[0] === selection.job.repositoryId && d[2] === 1 && d[3] === 1));
  const confirmed = d && consistent ? { ...fence, githubRunId: d[1], githubAttempt: d[2] } : null;
  const facts: GrantControlFacts = {
    fence,
    gate: !consistent ? "denied" : d ? "dispatched" : "pre_dispatch",
    selection: consistent ? selection : null,
    confirmedDispatch: confirmed,
    activeClaim:
      confirmed && d && ((d[4] > 0 && d[6] === 1) || (newClaim && d[4] === 0 && g?.[9] === 0 && s.leaseHash === null))
        ? { ...confirmed, generation: d[4] || 1 }
        : null,
    nextSend: null,
  };
  return { prior, facts };
}
type ClaimContext = { p: Principal; digest: string };
class ControlStore implements GrantControlStore {
  private db: Db;
  private claim: ClaimContext | undefined;
  constructor(db: Db, claim?: ClaimContext) {
    this.db = db;
    this.claim = claim;
  }
  async transaction<T>(
    run: string,
    update: (f: GrantControlFacts | null, r: GrantRecord | null) => { value: T; save?: GrantRecord },
  ) {
    const raw = (await this.db.one(projection, [run]))?.snap;
    if (typeof raw !== "string") return update(null, null).value;
    const s = JSON.parse(raw) as Snapshot;
    if (this.claim && (this.claim.p.workspaceId !== s.workspace || this.claim.p.ownerId !== s.owner))
      return update(null, null).value;
    const { facts, prior } = read(s, !!this.claim);
    const { value, save } = update(facts, prior);
    if (!save) return value; // read-only result; callers may not treat it as spending authorization
    const actions: Stmt[] = [];
    if (!prior) {
      actions.push({
        sql: `INSERT INTO ai_runtime_grants(run_id,workspace_id,owner_id,authorization_generation,dispatch_generation,
          selection_json,expires_ms,mode,settings_revision,max_attempts,max_tokens)
          SELECT run_id,workspace_id,owner_id,authorization_generation,1,selection_json,expires_ms,'transcripts_only',settings_revision,max_attempts,max_tokens
          FROM ai_hosted_intents WHERE run_id=?`,
        args: [run],
      });
    } else if (save.dispatch && !prior.dispatch) {
      actions.push({
        sql: "UPDATE ai_runtime_grants SET bound_repository_id=?,bound_github_run_id=?,bound_github_attempt=? WHERE run_id=?",
        args: [save.selection.job.repositoryId, save.dispatch.githubRunId, save.dispatch.githubAttempt, run],
      });
    } else if (save.claimed && !prior.claimed && this.claim) {
      actions.push(
        {
          sql: "UPDATE ai_runtime_dispatches SET claim_generation=?,claim_expires_ms=? WHERE run_id=?",
          args: [save.claimed.generation, save.claimed.expiresAt, run],
        },
        {
          sql: "UPDATE ai_runtime_grants SET lease_generation=?,lease_expires_ms=? WHERE run_id=?",
          args: [save.claimed.generation, save.claimed.expiresAt, run],
        },
        { sql: "UPDATE ai_hosted_intents SET lease_hash=? WHERE run_id=?", args: [this.claim.digest, run] },
      );
    } else {
      throw Error("Unsupported hosted grant transition");
    }
    const expires = save.claimed?.expiresAt ?? save.selection.expiresAt;
    await this.db.tx(actions, { sql: `(${projection})=? AND ${dbNow}<?`, args: [run, raw, expires] });
    return value;
  }
}
const inertVerifier: GrantJobVerifier = { verify: async () => null };
export class HostedGrants {
  private db: Db;
  private verifier: GrantJobVerifier;
  constructor(db: Db, verifier: GrantJobVerifier) {
    this.db = db;
    this.verifier = verifier;
  }
  /** Internal only. Idempotent safety: a lost freeze response does not authorize another queue/dispatch. */
  async freeze(run: string) {
    try {
      return (await aiGrants(new ControlStore(this.db), inertVerifier, Date.now).freeze(run)).ok;
    } catch (e) {
      if (e instanceof DbError && e.guard) return false;
      throw e;
    }
  }
  async bind(run: string) {
    try {
      return (await aiGrants(new ControlStore(this.db), inertVerifier, Date.now).bind(run)).ok;
    } catch (e) {
      if (e instanceof DbError && e.guard) return false;
      throw e;
    }
  }
  async claim(p: Principal, run: string, evidence: unknown) {
    const bytes = crypto.getRandomValues(new Uint8Array(32)),
      token = b64url(bytes);
    const digest = await sha256(token),
      store = new ControlStore(this.db, { p, digest });
    try {
      const result = await aiGrants(store, this.verifier, Date.now).claim(run, evidence);
      if (!result.ok) return null;
      const row = await this.db.one(
        `SELECT g.lease_expires_ms FROM ai_hosted_intents i JOIN ai_runtime_grants g USING(run_id)
        WHERE (i.run_id,i.workspace_id,i.owner_id,i.lease_hash)=(?,?,?,?) AND g.revoked=0 AND i.state='active' AND g.lease_expires_ms>${dbNow}`,
        [run, p.workspaceId, p.ownerId, digest],
      );
      return row ? { ...result.value, expiresAt: Number(row.lease_expires_ms), token } : null;
    } catch (e) {
      if (e instanceof DbError && e.guard) return null;
      throw e;
    }
  }
  /** Verify a single incoming RPC's actor and control lease only. Entitlement to a frozen route
   * can disappear without revoking the actor's ability to reconcile a previous attempt.
   * Repeat actor/claim and frozenRouteEligible at final reservation, never use this as a send token. */
  async authenticate(p: Principal, run: string, generation: number, leaseToken: string, evidence: unknown) {
    if (generation !== 1 || typeof leaseToken !== "string" || !/^[-_A-Za-z0-9]{43}$/.test(leaseToken)) return null;
    let job: VerifiedGrantJob | null;
    try {
      job = await this.verifier.verify(evidence);
    } catch {
      return null;
    }
    if (!job || !Number.isSafeInteger(job.expiresAt)) return null;
    const digest = await sha256(leaseToken);
    const row = await this.db.one(`SELECT snap,${dbNow} AS now FROM (${projection})`, [run]);
    if (typeof row?.snap !== "string") return null;
    const s = JSON.parse(row.snap) as Snapshot,
      { facts, prior } = read(s);
    if (
      s.workspace !== p.workspaceId ||
      s.owner !== p.ownerId ||
      s.leaseHash !== digest ||
      facts.gate !== "dispatched" ||
      prior?.revoked ||
      !facts.activeClaim ||
      !prior?.claimed ||
      prior.claimed.generation !== generation ||
      facts.activeClaim.generation !== generation ||
      !prior.dispatch ||
      prior.dispatch.githubRunId !== job.githubRunId ||
      prior.dispatch.githubAttempt !== job.githubAttempt ||
      facts.activeClaim.githubRunId !== job.githubRunId ||
      facts.activeClaim.githubAttempt !== job.githubAttempt
    )
      return null;
    for (const key of Object.keys(prior.selection.job) as (keyof typeof prior.selection.job)[])
      if (prior.selection.job[key] !== job[key]) return null;
    const expiresAt = Math.min(job.expiresAt, prior.claimed.expiresAt, s.dispatch?.[5] ?? 0);
    if (!(expiresAt > Number(row.now))) return null;
    return {
      appRunId: run,
      claimGeneration: generation,
      expiresAt,
      identity: { githubRunId: job.githubRunId, githubAttempt: job.githubAttempt } satisfies Identity,
    };
  }
}
