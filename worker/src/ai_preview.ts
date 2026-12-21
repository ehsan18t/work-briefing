import type { AiConnection, AiPreset } from "../../shared/ai.ts";
import {
  type ConsentConfirmation,
  type ConsentReceipt,
  DATA_CLASSES,
  type Preview,
  type PreviewCandidate,
  type PreviewClass,
  type PreviewTarget,
  TRANSCRIPT_FIELDS,
  TRANSCRIPT_RECIPE,
  TRANSCRIPT_STAGE,
} from "../../shared/ai_preview.ts";
import { providerCatalog } from "./ai_providers.ts";
import { AiSettingsStore } from "./ai_settings.ts";
import { sha256 } from "./crypto.ts";
import { type Db, DbError, type Stmt } from "./db.ts";
import { HttpError } from "./http.ts";

export type PreviewPrincipal = { ownerId: string; workspaceId: string };
export type PreviewProof = PreviewPrincipal & {
  sourceId: string;
  /** Scope-checked display title, not a body excerpt. */
  sourceLabel: string;
  sourceRevision: string;
  metadataRevision: string;
  recipe: typeof TRANSCRIPT_RECIPE;
  renderDigest: string;
  generation: number;
  validUntilMs: number;
  requiredClasses: readonly PreviewClass[];
  capability: "runtime_off" | "runner_update" | "ready";
  routes: readonly {
    id: string;
    approvalRevision: number;
    poolLabel: string;
    upstreamLabel: string;
    terms: "verified" | "blocked" | "unknown";
  }[];
};
/** Worker-only authority: prove the exact committed source and all metadata, account/terms and capability facts.
 * The generation is published in control storage, monotonically and without reuse. Neither runner nor browser
 * supplies this projection. A missing/ambiguous/unauthorized source returns null, never cross-tenant hints.
 * This is NOT an atomic view across stores: send/apply must independently recheck actual content and authority. */
export type PreviewAuthority = (
  p: PreviewPrincipal,
  target: PreviewTarget,
  settingsRevision: number,
  selected: readonly string[],
) => Promise<PreviewProof | null>;
const clock = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const ttl = 5 * 60_000;
export type ConsentConsumption = {
  target: PreviewTarget;
  sourceRevision: string;
  metadataRevision: string;
  renderDigest: string;
  authorityGeneration: number;
  authorityValidUntilMs: number;
  expiresMs: number;
  settingsRevision: number;
  presetId: string;
  presetRevision: number;
  approvedConnectionIds: string[];
  approvedDataClasses: PreviewClass[];
  paid: false;
  frozenDigest: string;
  guard: Stmt;
  mark: Stmt;
};
const catalog = providerCatalog();
const policyQuery = `SELECT json_group_array(json_array(connection_id,revision,active,connection_revision,credential_revision,
 connection_generation,billing,allowed_classes_json,pool_policy_id,data_policy_id,budget_policy_id)) FROM
 (SELECT * FROM ai_runtime_approvals WHERE owner_id=? AND connection_id IN (SELECT value FROM json_each(?)) ORDER BY connection_id)`;
const validLabel = (x: unknown, n = 256): x is string =>
  typeof x === "string" &&
  x.length > 0 &&
  x.length <= n &&
  x.isWellFormed() &&
  !Array.from(x).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const classes = (v: unknown): v is PreviewClass[] =>
  Array.isArray(v) &&
  v.length <= DATA_CLASSES.length &&
  new Set(v).size === v.length &&
  v.every((k) => DATA_CLASSES.includes(k));
function denied(): never {
  throw new HttpError(409, "ai_preview_changed", "The preview is unavailable or has changed. Create a new preview.");
}
function missing(): never {
  throw new HttpError(404, "not_found", "AI preview unavailable.");
}
function same(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
type Policy = [
  string,
  number,
  number,
  number,
  number,
  number,
  PreviewCandidate["billing"],
  string,
  string,
  string,
  string,
];
function candidate(
  c: AiConnection,
  i: number,
  policy: Policy | undefined,
  proof: PreviewProof,
  required: PreviewClass[],
): PreviewCandidate {
  const current =
    policy &&
    policy[2] === 1 &&
    policy[3] === c.revision &&
    policy[4] === c.credential_revision &&
    policy[5] === c.authorization_generation
      ? policy
      : null;
  const external = current ? proof.routes.find((r) => r.id === c.id && r.approvalRevision === current[1]) : null;
  const billing = current?.[6] ?? "unknown";
  const terms = external?.terms ?? "unknown";
  const scope: unknown = current ? JSON.parse(current[7]) : [];
  const supported = catalog.some((m) => m.provider === c.provider && m.protocol === c.protocol && m.model === c.model);
  const status =
    c.deleted || !c.enabled || !c.key_set
      ? "disabled"
      : !supported
        ? "unsupported"
        : billing === "paid"
          ? "paid_not_allowed"
          : !external
            ? "unverified_pool"
            : billing !== "known_nonbillable"
              ? "unknown_billing"
              : terms !== "verified"
                ? "terms_not_verified"
                : !classes(scope) || !required.every((k) => scope.includes(k))
                  ? "scope_not_approved"
                  : "eligible";
  return {
    connection_id: c.id,
    name: c.name,
    position: i,
    provider: c.provider,
    protocol: c.protocol,
    model: c.model,
    account_pool_label: external?.poolLabel ?? null,
    upstream_label: external?.upstreamLabel ?? null,
    billing,
    terms,
    status,
    possible_data_classes: required,
  };
}
const headQuery = `SELECT w.enabled,w.authorization_generation,h.generation,h.valid_until_ms
 FROM ai_runtime_workspaces w JOIN ai_preview_authority_heads h USING(owner_id,workspace_id)
 WHERE w.owner_id=? AND w.workspace_id=? AND h.source_id=?`;
export class ConsentStore {
  private db: Db;
  private authority: PreviewAuthority;
  constructor(db: Db, authority: PreviewAuthority) {
    this.db = db;
    this.authority = authority;
  }
  private async resolve(p: PreviewPrincipal, target: PreviewTarget) {
    const db = this.db;
    const settings = await new AiSettingsStore(db, p.ownerId, { catalog }).read();
    const binding = settings.bindings.find((b) => b.context === "interactive" && b.stage === TRANSCRIPT_STAGE);
    const selected = target.preset_override_id ?? binding?.preset_id;
    const preset: AiPreset | undefined = settings.presets.find((r) => r.id === selected && !r.deleted);
    if (target.preset_override_id && !preset) missing();
    const ids = preset?.connection_ids ?? [];
    const proof = await this.authority(p, target, settings.settings_revision, [...ids]);
    if (
      !proof ||
      proof.ownerId !== p.ownerId ||
      proof.workspaceId !== p.workspaceId ||
      proof.sourceId !== target.source_id ||
      proof.recipe !== TRANSCRIPT_RECIPE ||
      !validLabel(proof.sourceLabel) ||
      !validLabel(proof.sourceRevision) ||
      !validLabel(proof.metadataRevision) ||
      !/^[a-f0-9]{64}$/.test(proof.renderDigest) ||
      !Number.isSafeInteger(proof.generation) ||
      proof.generation < 1 ||
      !Number.isSafeInteger(proof.validUntilMs) ||
      !classes(proof.requiredClasses) ||
      !["transcripts", "identity", "project_vocabulary"].every((c) =>
        proof.requiredClasses.includes(c as PreviewClass),
      ) ||
      !["runtime_off", "runner_update", "ready"].includes(proof.capability) ||
      !Array.isArray(proof.routes) ||
      proof.routes.length > ids.length ||
      new Set(proof.routes.map((r) => r.id)).size !== proof.routes.length ||
      proof.routes.some(
        (r) =>
          !ids.includes(r.id) ||
          !validLabel(r.poolLabel, 120) ||
          !validLabel(r.upstreamLabel, 120) ||
          !["verified", "blocked", "unknown"].includes(r.terms),
      )
    )
      missing();
    const key = [p.ownerId, p.workspaceId, target.source_id];
    const lookup = [p.ownerId, JSON.stringify(ids)];
    const [hs, rs] = await db.tx(
      [
        { sql: headQuery, args: key },
        { sql: `SELECT (${policyQuery}) raw,${clock} now`, args: lookup },
      ],
      undefined,
      "read",
    );
    const h = hs?.[0];
    const r = rs?.[0];
    if (
      !h ||
      !r ||
      h.generation !== proof.generation ||
      Number(h.valid_until_ms) !== proof.validUntilMs ||
      proof.validUntilMs <= Number(r.now)
    )
      missing();
    const raw = String(r.raw);
    const approvals = JSON.parse(raw) as Policy[];
    const required = DATA_CLASSES.filter((k) => proof.requiredClasses.includes(k));
    const candidates = ids.map((id, i) => {
      const c = settings.connections.find((c) => c.id === id);
      if (!c) denied();
      return candidate(
        c,
        i,
        approvals.find((a) => a[0] === id),
        proof,
        required,
      );
    });
    const capability =
      proof.capability === "runtime_off" || h.enabled !== 1
        ? "runtime_off"
        : proof.capability === "runner_update"
          ? "runner_update"
          : !preset
            ? "no_preset"
            : !candidates.some((c) => c.status === "eligible")
              ? "no_eligible_routes"
              : "ready_to_confirm";
    const view: Preview = {
      stage: TRANSCRIPT_STAGE,
      context: "interactive",
      source_id: target.source_id,
      source_label: proof.sourceLabel,
      source_revision: proof.sourceRevision,
      preset_id: preset?.id ?? null,
      preset_name: preset?.name ?? null,
      preset_revision: preset?.revision ?? null,
      required_data_classes: required,
      possible_fields: TRANSCRIPT_FIELDS,
      candidates,
      capability,
      preview_id: null,
      expires_ms: null,
    };
    const digest = await sha256(
      JSON.stringify([
        p.ownerId,
        p.workspaceId,
        target.preset_override_id ?? null,
        settings.settings_revision,
        h.authorization_generation,
        proof.generation,
        proof.recipe,
        proof.renderDigest,
        proof.metadataRevision,
        proof.validUntilMs,
        raw,
        view,
      ]),
    );
    const guard: Stmt = {
      sql: `COALESCE((SELECT revision FROM ai_settings_versions WHERE user_id=?),0)=? AND EXISTS(SELECT 1 FROM (${headQuery}) WHERE enabled=1 AND authorization_generation=? AND generation=? AND valid_until_ms=?) AND (${policyQuery})=? AND ${clock}<?`,
      args: [
        p.ownerId,
        settings.settings_revision,
        ...key,
        Number(h.authorization_generation),
        proof.generation,
        proof.validUntilMs,
        ...lookup,
        raw,
        proof.validUntilMs,
      ],
    };
    return { view, digest, guard, proof, settingsRevision: settings.settings_revision, now: Number(r.now) };
  }
  private async write(stmts: Stmt[], guard: Stmt) {
    try {
      return await this.db.tx(stmts, guard);
    } catch (e) {
      if (e instanceof DbError && e.guard) denied();
      throw e;
    }
  }
  async preview(p: PreviewPrincipal, target: PreviewTarget): Promise<Preview> {
    const { view, guard, digest, proof, now } = await this.resolve(p, target);
    if (view.capability !== "ready_to_confirm") return view;
    const id = crypto.randomUUID();
    const expiry = Math.min(now + ttl, proof.validUntilMs);
    // Cap live previews; expiry uses the DB clock while holding the write lock. No accepted work is erased.
    await this.write(
      [
        {
          sql: `DELETE FROM ai_consent_previews WHERE owner_id=? AND workspace_id=? AND expires_ms<=${clock} AND consumed_by_run IS NULL`,
          args: [p.ownerId, p.workspaceId],
        },
        {
          sql: "INSERT INTO ai_consent_previews(id,owner_id,workspace_id,source_id,override_id,digest,expires_ms) VALUES(?,?,?,?,?,?,?)",
          args: [id, p.ownerId, p.workspaceId, target.source_id, target.preset_override_id ?? null, digest, expiry],
        },
      ],
      {
        sql: `(${guard.sql}) AND ${clock}<? AND (SELECT count(*) FROM ai_consent_previews WHERE owner_id=? AND workspace_id=? AND expires_ms>${clock})<32`,
        args: [...(guard.args ?? []), expiry, p.ownerId, p.workspaceId],
      },
    );
    return { ...view, preview_id: id, expires_ms: expiry };
  }
  async confirm(p: PreviewPrincipal, input: ConsentConfirmation): Promise<ConsentReceipt> {
    if (input.confirm !== true || input.paid !== false) denied();
    const k = [input.preview_id, p.ownerId, p.workspaceId];
    const row = await this.db.one(
      `SELECT source_id,override_id,digest,expires_ms FROM ai_consent_previews WHERE (id,owner_id,workspace_id)=(?,?,?) AND expires_ms>${clock} AND consumed_by_run IS NULL`,
      k,
    );
    if (!row) denied();
    const target: PreviewTarget = {
      stage: TRANSCRIPT_STAGE,
      source_id: String(row.source_id),
      ...(row.override_id ? { preset_override_id: String(row.override_id) } : {}),
    };
    const { digest, guard, view } = await this.resolve(p, target);
    const allowed = view.candidates.filter((c) => c.status === "eligible").map((c) => c.connection_id);
    if (
      digest !== row.digest ||
      view.capability !== "ready_to_confirm" ||
      !same(input.approved_connection_ids, allowed) ||
      !same(input.approved_data_classes, view.required_data_classes)
    )
      denied();
    const condition = `(id,owner_id,workspace_id)=(?,?,?) AND digest=? AND expires_ms>${clock} AND consumed_by_run IS NULL`;
    const args = [...k, digest];
    const [rows] = await this.write(
      [
        {
          sql: `UPDATE ai_consent_previews SET consent_id=COALESCE(consent_id,?) WHERE ${condition} RETURNING consent_id,expires_ms`,
          args: [crypto.randomUUID(), ...args],
        },
      ],
      guard,
    );
    if (!rows?.[0]) denied();
    return { consent_id: String(rows[0].consent_id), expires_ms: Number(rows[0].expires_ms) };
  }
  /** Internal preflight only, NOT a grant. The run coordinator must include BOTH guard and mark
   * in one serialized Control transaction, mark FIRST, then its own authorized run write. Never expose these over HTTP.
   * Subsequent dispatch/send still verify committed source, lease, budget and destination authority. */
  async prepareConsumption(p: PreviewPrincipal, consentId: string, runId: string): Promise<ConsentConsumption> {
    if (!validLabel(consentId) || !validLabel(runId)) denied();
    const k = [consentId, p.ownerId, p.workspaceId];
    const pred = "(consent_id,owner_id,workspace_id)=(?,?,?) AND consumed_by_run IS NULL";
    const row = await this.db.one(
      `SELECT source_id,override_id,digest,expires_ms FROM ai_consent_previews WHERE ${pred} AND expires_ms>${clock}`,
      k,
    );
    if (!row) denied();
    const target: PreviewTarget = {
      stage: TRANSCRIPT_STAGE,
      source_id: String(row.source_id),
      ...(row.override_id ? { preset_override_id: String(row.override_id) } : {}),
    };
    const { digest, guard, view, proof, settingsRevision } = await this.resolve(p, target);
    if (
      digest !== row.digest ||
      view.capability !== "ready_to_confirm" ||
      !view.preset_id ||
      view.preset_revision === null
    )
      denied();
    const expiresMs = Number(row.expires_ms);
    const exact = `${pred} AND digest=? AND expires_ms=?`;
    // The write-lock guard is the single expiry decision. The first UPDATE in that same
    // transaction targets the same immutable row even if the wall clock ticks past expiry.
    return {
      target,
      sourceRevision: view.source_revision,
      metadataRevision: proof.metadataRevision,
      renderDigest: proof.renderDigest,
      authorityGeneration: proof.generation,
      authorityValidUntilMs: proof.validUntilMs,
      expiresMs,
      settingsRevision,
      presetId: view.preset_id,
      presetRevision: view.preset_revision,
      approvedConnectionIds: view.candidates.filter((c) => c.status === "eligible").map((c) => c.connection_id),
      approvedDataClasses: [...view.required_data_classes],
      paid: false as const,
      frozenDigest: digest,
      guard: {
        sql: `(${guard.sql}) AND EXISTS(SELECT 1 FROM ai_consent_previews WHERE ${exact} AND expires_ms>${clock})`,
        args: [...(guard.args ?? []), ...k, digest, expiresMs],
      },
      mark: {
        sql: `UPDATE ai_consent_previews SET consumed_by_run=? WHERE ${exact}`,
        args: [runId, ...k, digest, expiresMs],
      },
    };
  }
}
