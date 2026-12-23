// Orchestrates two *separate* stores. Workspace state excludes competing local writers;
// the only authorities for dispatch, execution and acknowledgment are the verified Control adapters.
import type { HostedRunnerStatus, HostedRunView, HostedTranscriptCatalog } from "../../shared/ai_hosted_run_api.ts";
import type { HostedTranscriptResult } from "../../shared/ai_transcript_result.ts";
import type { HostedGrants } from "./ai_grant_store.ts";
import { canRetireCancelledHostedSlot, retireCompletedHostedSlot } from "./ai_hosted_apply.ts";
import { cancelHostedRun, dbNow, queueHostedRun } from "./ai_hosted_runs.ts";
import type { JobApiPorts } from "./ai_job_api.ts";
import type { ConsentStore, PreviewPrincipal } from "./ai_preview.ts";
import { type Db, type Row, str } from "./db.ts";
import { HttpError } from "./http.ts";

export const stage = "transcript_extraction" as const;
export const uuid = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
export type Owner = PreviewPrincipal;
export type Prepared = {
  workspace_id: string;
  work: import("../../shared/ai_job_wire.ts").JobWork;
  recipe: "transcript.extract.legacy-yaml:v1";
  message_sha256: string;
  settings_version: number;
};
export const held = () => new HttpError(409, "hosted_run_held", "This run needs reconciliation. It was not restarted.");
export const disabled = () => new HttpError(409, "hosted_unavailable", "Hosted AI is unavailable.");
export const notFound = () => new HttpError(404, "not_found", "Not found.");
export type HostedRecovery = {
  owner(ownerId: string): Promise<Owner | null>;
  current(p: Owner, workspace?: Db): Promise<HostedRunView | null>;
  byConsent(p: Owner, id: string, workspace?: Db): Promise<HostedRunView | null>;
  read(p: Owner, run: string, workspace?: Db): Promise<HostedRunView | null>;
  cancel(p: Owner, workspace: Db, run: string): Promise<HostedRunView | null>;
  pendingStart(p: Owner, workspace: Db, consentId?: string): Promise<string | null>;
  clearPendingStart(
    p: Owner,
    workspace: Db,
    nonce: string,
  ): Promise<{ cleared: boolean; run: HostedRunView | null } | null>;
};
export type HostedRuntime = HostedRecovery & {
  job: JobApiPorts;
  // Must authenticate independently (fresh job OIDC + exact dispatch/release/current claimable
  // intent), return references only, and never create a grant, claim, or send.
  prepare(job: import("./ai_grants.ts").VerifiedGrantJob, runId: string): Promise<Prepared | null>;
  result?(p: Owner, run: string | null): Promise<HostedTranscriptResult | null>;
  status(p: Owner): Promise<HostedRunnerStatus>;
  catalog(p: Owner): Promise<HostedTranscriptCatalog>;
  consent: ConsentStore;
  start(p: Owner, workspace: Db, consentId: string): Promise<{ run: HostedRunView; created: boolean }>;
};
type RecoveryOperations = {
  lookup(p: Owner, consentId: string): Promise<string | null>;
  currentId(p: Owner): Promise<string | null>;
  fenceStart(p: Owner, consentId: string): Promise<{ fenced: true } | { fenced: false; run: string }>;
  read(p: Owner, run: string): Promise<HostedRunView | null>;
  cancel(p: Owner, run: string): Promise<boolean>;
  retireCompleted?(p: Owner, ws: Db, run: string, observed?: Readonly<Row>): Promise<boolean>;
  // Durable Control decision only: terminal plus no possible outstanding protected Workspace
  // apply. If evidence is missing, do not clear the Workspace slot even after cancellation.
  canRetire(p: Owner, run: string, ws: Db): Promise<boolean>;
};
export type HostedRunOperations = RecoveryOperations & {
  consentValid(p: Owner, consentId: string): Promise<boolean>;
  queue(p: Owner, consentId: string): Promise<{ runId: string; created: boolean } | null>;
  // Freeze and dispatch an exact dedicated immutable release, then bind. Dispatch internally
  // consumes its single-use intent before transport. False/exception never means retry.
  launch(p: Owner, run: string): Promise<boolean>;
};
function controlRecoveryOperations(control: Db, canRetire: RecoveryOperations["canRetire"]): RecoveryOperations {
  return {
    async currentId(p) {
      const r = await control.one(
        "SELECT run_id FROM ai_hosted_intents WHERE (owner_id,workspace_id)=(?,?) ORDER BY (state='active') DESC,rowid DESC LIMIT 1",
        [p.ownerId, p.workspaceId],
      );
      return str(r?.run_id) || null;
    },
    async lookup(p, id) {
      const r = await control.one(
        "SELECT run_id FROM ai_hosted_intents WHERE (owner_id,workspace_id,consent_id)=(?,?,?)",
        [p.ownerId, p.workspaceId, id],
      );
      return str(r?.run_id) || null;
    },
    async fenceStart(p, id) {
      const args = [...tenant(p), id];
      const [, result] = await control.tx([
        {
          sql: `INSERT INTO ai_hosted_start_fences(owner_id,workspace_id,consent_id)
          SELECT owner_id,workspace_id,? FROM ai_runtime_workspaces WHERE (owner_id,workspace_id)=(?,?)
          AND NOT EXISTS(SELECT 1 FROM ai_hosted_intents WHERE (owner_id,workspace_id,consent_id)=(?,?,?))
          ON CONFLICT(owner_id,workspace_id,consent_id) DO NOTHING`,
          args: [id, ...tenant(p), ...args],
        },
        {
          sql: `SELECT (SELECT run_id FROM ai_hosted_intents WHERE (owner_id,workspace_id,consent_id)=(?,?,?)) AS run,
          EXISTS(SELECT 1 FROM ai_hosted_start_fences WHERE (owner_id,workspace_id,consent_id)=(?,?,?)) AS fenced`,
          args: [...args, ...args],
        },
      ]);
      const r = result?.[0];
      if (r?.fenced === 1 && r.run === null) return { fenced: true };
      if (r?.fenced === 0 && uuid(r.run)) return { fenced: false, run: r.run };
      throw held();
    },
    async read(p, id) {
      const r = await control.one(
        `SELECT CASE WHEN i.state='cancelled' THEN 'cancelled' WHEN i.state='done' THEN 'complete'
        WHEN i.state<>'active' OR i.expires_ms<=${dbNow} OR EXISTS(SELECT 1 FROM ai_runtime_work_holds h WHERE h.workspace_id=i.workspace_id AND h.attempt_id IN (SELECT attempt_id FROM ai_runtime_attempts a WHERE a.run_id=i.run_id)) THEN 'held'
        WHEN EXISTS(SELECT 1 FROM ai_runtime_grants g WHERE g.run_id=i.run_id AND g.lease_generation>0 AND g.lease_expires_ms>${dbNow}) THEN 'running'
        WHEN NOT EXISTS(SELECT 1 FROM ai_runtime_dispatches d WHERE d.run_id=i.run_id) OR EXISTS(SELECT 1 FROM ai_runtime_grants g WHERE g.run_id=i.run_id AND g.lease_generation>0 AND g.lease_expires_ms<=${dbNow}) THEN 'held'
        ELSE 'pending' END AS state FROM ai_hosted_intents i WHERE (owner_id,workspace_id,run_id)=(?,?,?)`,
        [p.ownerId, p.workspaceId, id],
      );
      return r ? { id, stage, state: r.state as HostedRunView["state"] } : null;
    },
    cancel: (p, id) => cancelHostedRun(control, p, id),
    retireCompleted: (p, ws, id, observed) => retireCompletedHostedSlot(control, p.ownerId, ws, id, observed),
    canRetire,
  };
}
export function controlOperations(
  control: Db,
  consent: ConsentStore,
  grants: HostedGrants,
  sterileDispatch: (p: Owner, run: string) => Promise<boolean>,
  canRetire: HostedRunOperations["canRetire"],
): HostedRunOperations {
  return {
    ...controlRecoveryOperations(control, canRetire),
    async consentValid(p, id) {
      // The trigger is the final guarantee; the read keeps rejected replays from depositing a new slot.
      if (
        await control.one("SELECT 1 FROM ai_hosted_start_fences WHERE (owner_id,workspace_id,consent_id)=(?,?,?)", [
          ...tenant(p),
          id,
        ])
      )
        return false;
      await consent.prepareConsumption(p, id, crypto.randomUUID());
      return true;
    },
    queue: (p, id) => queueHostedRun(control, consent, p, id),
    async launch(p, id) {
      if (!(await grants.freeze(id))) return false;
      // Never call the legacy dispatch adapter, even where a stale frozen record pins that
      // workflow by mistake. Bind the exact independently checked sterile workflow location.
      const row = await control.one(
        `SELECT json_extract(install_snapshot,'$[1]') AS repo,json_extract(install_snapshot,'$[4]') AS tag,
        json_extract(selection_json,'$.job.workflowRef') AS workflow FROM ai_hosted_intents WHERE (owner_id,workspace_id,run_id)=(?,?,?) AND state='active' AND expires_ms>${dbNow}`,
        [p.ownerId, p.workspaceId, id],
      );
      if (!row?.repo || !row.tag || row.workflow !== `${row.repo}/.github/workflows/hosted-ai.yml@refs/tags/${row.tag}`)
        return false;
      return (await sterileDispatch(p, id)) && (await grants.bind(id));
    },
  };
}
const tenant = (p: Owner) => [p.ownerId, p.workspaceId];
export async function isHostedEnrolled(ws: Db, ownerId: string, workspaceId?: string): Promise<boolean> {
  // Pre-0018 workspaces cannot have enrollment. Do not mistake generic DB failures for absence.
  const available = await ws.one(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name='ai_hosted_workspace_enrollment'",
  );
  return (
    !!available &&
    !!(await ws.one(
      "SELECT 1 AS ok FROM ai_hosted_workspace_enrollment WHERE singleton=1 AND owner_id=? AND (? IS NULL OR workspace_id=?)",
      [ownerId, workspaceId ?? null, workspaceId ?? null],
    ))
  );
}
// Caller has independently verified Control claim for this exact dispatch and immutable job;
// a workspace claim row cannot grant or revive it. A cancelled slot cannot be reinstalled.
export async function mirrorHostedClaim(ws: Db, p: Owner, run: string, dispatch: number, claim: number) {
  if (!uuid(run) || !Number.isSafeInteger(dispatch) || !Number.isSafeInteger(claim) || Math.min(claim, dispatch) <= 0)
    return false;
  const r = await ws.one(
    `UPDATE ai_hosted_workspace_slot SET dispatch_generation=?,claim_generation=? WHERE singleton=1 AND (owner_id,workspace_id,run_id)=(?,?,?)
    AND cancelled=0 AND ((dispatch_generation=0 AND claim_generation=0) OR (dispatch_generation=? AND claim_generation=?)) RETURNING run_id`,
    [dispatch, claim, ...tenant(p), run, dispatch, claim],
  );
  return r?.run_id === run;
}
const runView = (ops: RecoveryOperations) => async (p: Owner, id: string) => {
  const r = await ops.read(p, id);
  if (!r || r.id !== id || r.stage !== stage) throw held();
  return r;
};
export function coordinateHostedRuns(ops: HostedRunOperations) {
  const view = runView(ops);
  return {
    ...coordinateHostedRecovery(ops),
    async start(p: Owner, ws: Db, consentId: string) {
      if (!uuid(consentId)) throw disabled();
      const old = await ops.lookup(p, consentId);
      if (old) return { run: await view(p, old), created: false };
      if (!(await ops.consentValid(p, consentId))) throw disabled();
      // Inline reclamation is limited to a previously proved complete predecessor.
      // Retrying a start never dispatches an older job or clears an unknown/null run.
      const prev = await ws.one(
        `SELECT s.owner_id,s.workspace_id,s.run_id,s.consent_id,s.nonce,s.mode,s.cancelled,s.dispatch_generation,s.claim_generation
        FROM ai_hosted_workspace_slot s JOIN ai_hosted_workspace_enrollment e USING(singleton,owner_id,workspace_id)
        WHERE (s.owner_id,s.workspace_id)=(?,?)`,
        tenant(p),
      );
      if (prev) {
        // Repairing lost apply acknowledgments or cancelling a retained slot may take
        // several independent reads/writes. Never combine either with a new dispatch.
        // An explicit owner status/cancel can do that no-send recovery separately.
        if (
          typeof prev.run_id !== "string" ||
          !(await ops.retireCompleted?.(p, ws, prev.run_id, prev).catch(() => false))
        ) {
          // A concurrent delivery of this same consent can own a provisional slot while
          // Control still has no run. Leave its exact-consent recovery intact. A different
          // slot alone cannot rule out a run that appeared after the initial lookup.
          if (!uuid(prev.consent_id) || prev.consent_id === consentId || (await ops.lookup(p, consentId))) throw held();
          throw new HttpError(
            409,
            "hosted_predecessor_held",
            "Check or cancel the previous hosted run, then start again. No new run was started.",
          );
        }
      }
      const nonce = crypto.randomUUID();
      let won = false;
      try {
        const [rs] = await ws.tx([
          {
            sql: `INSERT INTO ai_hosted_workspace_slot(singleton,owner_id,workspace_id,consent_id,nonce)
          SELECT 1,?,?,?,? WHERE EXISTS(SELECT 1 FROM ai_hosted_workspace_enrollment WHERE (owner_id,workspace_id)=(?,?))
          AND NOT EXISTS(SELECT 1 FROM runs WHERE state IN ('queued','dispatched','running')) ON CONFLICT(singleton) DO NOTHING RETURNING nonce`,
            args: [...tenant(p), consentId, nonce, ...tenant(p)],
          },
        ]);
        won = rs?.[0]?.nonce === nonce;
      } catch {
        throw held();
      }
      if (!won) {
        const again = await ops.lookup(p, consentId);
        if (again) return { run: await view(p, again), created: false };
        throw held();
      }
      // Do not unlock after transport loss: a Control queue may already have committed.
      let queued: Awaited<ReturnType<HostedRunOperations["queue"]>>;
      try {
        queued = await ops.queue(p, consentId);
      } catch {
        throw held();
      }
      if (!queued) {
        // Definitive rejection (no committed intent) by this single caller before dispatch.
        await ws.run(
          "DELETE FROM ai_hosted_workspace_slot WHERE (owner_id,workspace_id,consent_id,nonce)=(?,?,?,?) AND run_id IS NULL",
          [...tenant(p), consentId, nonce],
        );
        throw disabled();
      }
      const id = queued.runId;
      if (!uuid(id)) throw held();
      const bound = await ws.one(
        "UPDATE ai_hosted_workspace_slot SET run_id=? WHERE (owner_id,workspace_id,consent_id,nonce)=(?,?,?,?) AND cancelled=0 AND run_id IS NULL RETURNING run_id",
        [id, ...tenant(p), consentId, nonce],
      );
      if (bound?.run_id !== id) throw held();
      if (queued.created) {
        try {
          if (!(await ops.launch(p, id))) return { run: { id, stage, state: "held" as const }, created: true };
        } catch {
          return { run: { id, stage, state: "held" as const }, created: true };
        }
      }
      return { run: await view(p, id), created: queued.created };
    },
  };
}
function coordinateHostedRecovery(ops: RecoveryOperations): Omit<HostedRecovery, "owner"> {
  const view = runView(ops);
  async function clean(p: Owner, workspace: Db | undefined, r: HostedRunView | null) {
    // A lost DELETE acknowledgment must not replace an independently proven complete status.
    // Retrying reads/Sync only can safely check any exact slot still present.
    if (r?.state === "complete" && workspace) await ops.retireCompleted?.(p, workspace, r.id).catch(() => false);
    return r;
  }
  return {
    async pendingStart(p, ws, consentId) {
      const r = await ws.one(
        `SELECT nonce FROM ai_hosted_workspace_slot WHERE singleton=1 AND (owner_id,workspace_id)=(?,?)
        AND run_id IS NULL AND cancelled=0 AND (? IS NULL OR consent_id=?)`,
        [...tenant(p), consentId ?? null, consentId ?? null],
      );
      return uuid(r?.nonce) ? r.nonce : null;
    },
    async clearPendingStart(p, ws, nonce) {
      if (!uuid(nonce)) return null;
      const r = await ws.one(
        `SELECT consent_id FROM ai_hosted_workspace_slot WHERE singleton=1 AND (owner_id,workspace_id,nonce)=(?,?,?)
        AND run_id IS NULL AND cancelled=0`,
        [...tenant(p), nonce],
      );
      if (!uuid(r?.consent_id)) return null;
      const c = r.consent_id;
      // Do not infer safety from a missing run on a read. Write a durable Control tombstone
      // in the same serialization domain as queue. If a committed queue won, reveal its exact
      // run for owner reconciliation rather than tearing down its exclusion or guessing effects.
      const decision = await ops.fenceStart(p, c);
      if (!decision.fenced) return { cleared: false, run: await view(p, decision.run) };
      const removed = await ws.one(
        `DELETE FROM ai_hosted_workspace_slot WHERE singleton=1 AND (owner_id,workspace_id,consent_id,nonce)=(?,?,?,?)
        AND run_id IS NULL AND cancelled=0 RETURNING nonce`,
        [...tenant(p), c, nonce],
      );
      if (removed?.nonce !== nonce) throw held();
      return { cleared: true, run: null };
    },
    async read(p, id, workspace) {
      return clean(p, workspace, await ops.read(p, id));
    },
    async byConsent(p: Owner, id: string, workspace?: Db) {
      const run = await ops.lookup(p, id);
      return run ? clean(p, workspace, await view(p, run)) : null;
    },
    async current(p: Owner, workspace?: Db) {
      const run = await ops.currentId(p);
      return run ? clean(p, workspace, await view(p, run)) : null;
    },
    async cancel(p: Owner, ws: Db, id: string) {
      if (!(await ops.cancel(p, id))) return null;
      const current = await view(p, id);
      if (current.state !== "cancelled") throw held();
      // Handle queue-ACK loss before run_id was mirrored, without ever freeing a different run.
      const slot = await ws.one(
        "SELECT consent_id FROM ai_hosted_workspace_slot WHERE (owner_id,workspace_id)=(?,?)",
        tenant(p),
      );
      const consentId = str(slot?.consent_id);
      if (consentId && (await ops.lookup(p, consentId)) === id) {
        await ws.run(
          "UPDATE ai_hosted_workspace_slot SET cancelled=1,run_id=? WHERE (owner_id,workspace_id,consent_id)=(?,?,?) AND (run_id IS NULL OR run_id=?)",
          [id, ...tenant(p), consentId, id],
        );
        if (await ops.canRetire(p, id, ws))
          await ws.run(
            "DELETE FROM ai_hosted_workspace_slot WHERE (owner_id,workspace_id,run_id)=(?,?,?) AND cancelled=1",
            [...tenant(p), id],
          );
      }
      return current;
    },
  };
}

// Safe when provider/release/source authorities are absent or the operator paused sending.
// Never construct keys, runners, dispatchers or source readers for recovery-only work.
export function controlHostedRecovery(control: Db): HostedRecovery {
  const ops = controlRecoveryOperations(control, async (p, id, ws) => {
    // A successfully fenced terminal slot can be retired without touching uncertainty.
    if (await control.one("SELECT 1 FROM sqlite_schema WHERE name='ai_hosted_apply_permits' AND type='table'")) {
      if (await canRetireCancelledHostedSlot(control, p, ws, id)) return true;
      // With an installed covenant, never guess around a failed writer barrier, even with no attempts.
      return false;
    }
    // No observed attempts is sufficient only once the Control intent is terminal. An
    // attempted run may still need its protected receipt/apply interlock; never guess.
    const row = await control.one(
      `SELECT 1 AS safe FROM ai_hosted_intents i
      WHERE (i.owner_id,i.workspace_id,i.run_id)=(?,?,?) AND i.state IN('cancelled','done')
      AND NOT EXISTS(SELECT 1 FROM ai_runtime_attempts a WHERE a.run_id=i.run_id)`,
      [...tenant(p), id],
    );
    return row?.safe === 1;
  });
  return {
    ...coordinateHostedRecovery(ops),
    async owner(ownerId) {
      const found = await control.one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ai_hosted_intents'");
      if (!found) return null;
      const rows = await control.all("SELECT workspace_id FROM ai_runtime_workspaces WHERE owner_id=? LIMIT 2", [
        ownerId,
      ]);
      return rows.length === 1 && typeof rows[0]?.workspace_id === "string"
        ? { ownerId, workspaceId: rows[0].workspace_id }
        : null;
    },
  };
}
