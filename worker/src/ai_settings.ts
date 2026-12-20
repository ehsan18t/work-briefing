// Hosted AI settings only. No inference, network probes, key readback, or automatic grants.
import {
  AI_CONTEXTS,
  AI_PROTOCOLS,
  AI_STAGES,
  type AiBinding,
  type AiBindingChange,
  type AiConnection,
  type AiConnectionDraft,
  type AiContext,
  type AiModelOption,
  type AiPreset,
  type AiPresetDraft,
  type AiProvider,
  type AiSettingsView,
  type AiStage,
  type AiWriteReceipt,
} from "../../shared/ai.ts";
import { seal } from "./crypto.ts";
import { type Db, DbError, type Row, type Stmt } from "./db.ts";
import { HttpError } from "./http.ts";

type Options = {
  /** Static server-side fixtures/allowlist. Never populate from an HTTP request. */
  catalog: readonly AiModelOption[];
  /** A versioned AI-only Worker secret, never the app's APP_KEY. Not needed for non-secret edits. */
  key?: { version: number; secret: string };
};
type Edit<T> = { statements: Stmt[]; value: T };
const CURRENT = "COALESCE((SELECT revision FROM ai_settings_versions WHERE user_id=?),0)";
const HAS_KEY = `EXISTS (SELECT 1 FROM ai_credentials k WHERE k.user_id=c.user_id
  AND k.connection_id=c.id AND k.credential_revision=c.credential_revision)`;
// Archive rows stay addressable by ID to audit/grant code, but the editor need only see
// live presets and deleted ones still named by a binding (at most nine extra presets).
const VISIBLE_PRESETS = `visible_presets(id) AS (
  SELECT id FROM ai_presets WHERE user_id=? AND deleted=0
  UNION SELECT preset_id FROM ai_bindings WHERE user_id=? AND preset_id IS NOT NULL
)`;
const VISIBLE_ROUTES = `visible_routes AS (
  SELECT r.preset_id,r.position,r.connection_id FROM visible_presets v
  CROSS JOIN ai_preset_routes r WHERE r.user_id=? AND r.preset_id=v.id
)`;
function invalid(): never {
  throw new HttpError(
    400,
    "invalid_ai_settings",
    "Invalid AI settings. Check the selected options and required fields.",
  );
}
function conflict(): never {
  throw new HttpError(409, "stale_ai_settings", "Settings changed. Reload and review your changes.");
}
function revision(v: unknown, min: number): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= min && v < Number.MAX_SAFE_INTEGER ? v : invalid();
}
function fields(raw: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((k) => !keys.includes(k)))
    invalid();
  return raw as Record<string, unknown>;
}
function label(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80 || /[\p{Cc}\p{Cf}]/u.test(value))
    invalid();
  return value.trim();
}
function entityId(id: unknown): string {
  if (typeof id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) invalid();
  return id;
}
function includes<T extends string>(options: readonly T[], value: unknown): value is T {
  return typeof value === "string" && options.some((v) => v === value);
}
function modelAllowed(catalog: readonly AiModelOption[], c: AiModelOption): boolean {
  return (
    Object.hasOwn(AI_PROTOCOLS, c.provider) &&
    includes<string>(AI_PROTOCOLS[c.provider], c.protocol) &&
    catalog.some((x) => x.provider === c.provider && x.model === c.model && x.protocol === c.protocol)
  );
}
function connectionInput(raw: unknown, catalog: readonly AiModelOption[]): AiConnectionDraft {
  const d = fields(raw, ["name", "provider", "model", "protocol", "enabled", "account_id", "key"]);
  if (
    !includes(Object.keys(AI_PROTOCOLS) as AiProvider[], d.provider) ||
    !includes<string>(AI_PROTOCOLS[d.provider], d.protocol) ||
    typeof d.model !== "string" ||
    typeof d.enabled !== "boolean"
  )
    invalid();
  const model = catalog.find((c) => c.provider === d.provider && c.model === d.model && c.protocol === d.protocol);
  if (!model || !modelAllowed(catalog, model)) invalid();
  const account = d.account_id ?? null;
  if (d.provider === "cloudflare" ? typeof account !== "string" || !/^[0-9a-f]{32}$/i.test(account) : account !== null)
    invalid();
  const draft: AiConnectionDraft = {
    ...model,
    name: label(d.name),
    enabled: d.enabled,
    account_id: typeof account === "string" ? account.toLowerCase() : null,
  };
  if (Object.hasOwn(d, "key")) {
    if (typeof d.key !== "string" || !/^[!-~]{1,8192}$/.test(d.key)) invalid();
    draft.key = d.key;
  }
  return draft;
}
function presetInput(raw: unknown): AiPresetDraft {
  const d = fields(raw, ["name", "connection_ids"]);
  if (!Array.isArray(d.connection_ids) || d.connection_ids.length > 32) invalid();
  const ids = d.connection_ids.map(entityId);
  if (new Set(ids).size !== ids.length) invalid();
  return { name: label(d.name), connection_ids: ids };
}
function live<T extends { id: string; revision: number; deleted: boolean }>(
  items: T[],
  id: string,
  expected: number,
): T {
  const item = items.find((i) => i.id === entityId(id) && !i.deleted);
  if (!item) throw new HttpError(404, "ai_setting_not_found", "AI setting not found.");
  if (item.revision !== revision(expected, 1)) conflict();
  return item;
}
function connectionRow(r: Row): AiConnection {
  return {
    id: String(r.id),
    name: String(r.name),
    provider: r.provider as AiProvider,
    protocol: r.protocol as AiConnection["protocol"],
    model: String(r.model),
    account_id: r.account_id === null ? null : String(r.account_id),
    revision: Number(r.revision),
    credential_revision: Number(r.credential_revision),
    authorization_generation: Number(r.authorization_generation),
    enabled: r.enabled === 1,
    deleted: r.deleted === 1,
    key_set: r.key_set === 1,
  };
}
/** Used only inside the Worker with the registered key version and exact credential row. */
export function aiCredentialPurpose(user: string, id: string, credentialRevision: number, keyVersion: number): string {
  return JSON.stringify(["work-briefing.ai.credential", user, id, credentialRevision, keyVersion]);
}
export class AiSettingsStore {
  private readonly db: Db;
  private readonly user: string;
  private readonly options: Options;
  constructor(control: Db, authenticatedUserId: string, options: Options) {
    if (!authenticatedUserId) throw new Error("Missing authenticated workspace.");
    this.db = control;
    this.user = authenticatedUserId;
    this.options = options;
  }
  async read(): Promise<AiSettingsView> {
    const user = this.user;
    const [v = [], cs = [], ps = [], rs = [], bs = []] = await this.db.tx(
      [
        { sql: `SELECT ${CURRENT} AS revision`, args: [user] },
        {
          sql: `WITH ${VISIBLE_PRESETS},${VISIBLE_ROUTES}, visible_connections(id) AS (
            SELECT id FROM ai_connections WHERE user_id=? AND deleted=0
            UNION SELECT connection_id FROM visible_routes
          )
          SELECT c.id,c.name,c.provider,c.protocol,c.model,c.account_id,c.revision,c.credential_revision,
            c.authorization_generation,c.enabled,c.deleted,${HAS_KEY} AS key_set FROM visible_connections v
          CROSS JOIN ai_connections c WHERE c.user_id=? AND c.id=v.id ORDER BY c.name,c.id`,
          args: [user, user, user, user, user],
        },
        {
          sql: `WITH ${VISIBLE_PRESETS}
            SELECT p.id,p.name,p.revision,p.deleted FROM visible_presets v
            CROSS JOIN ai_presets p WHERE p.user_id=? AND p.id=v.id ORDER BY p.name,p.id`,
          args: [user, user, user],
        },
        {
          sql: `WITH ${VISIBLE_PRESETS},${VISIBLE_ROUTES}
            SELECT preset_id,connection_id FROM visible_routes ORDER BY preset_id,position`,
          args: [user, user, user],
        },
        {
          sql: "SELECT context,stage,preset_id,revision FROM ai_bindings WHERE user_id=? ORDER BY context,stage",
          args: [user],
        },
      ],
      undefined,
      "read",
    );
    const connections = cs.map(connectionRow);
    const available = new Set(
      connections
        .filter((c) => !c.deleted && c.enabled && c.key_set && modelAllowed(this.options.catalog, c))
        .map((c) => c.id),
    );
    const ordered = new Map<string, string[]>();
    for (const r of rs) {
      const id = String(r.preset_id);
      const ids = ordered.get(id) ?? [];
      ids.push(String(r.connection_id));
      ordered.set(id, ids);
    }
    const presets: AiPreset[] = ps.map((r) => {
      const ids = ordered.get(String(r.id)) ?? [];
      return {
        id: String(r.id),
        name: String(r.name),
        deleted: r.deleted === 1,
        revision: Number(r.revision),
        connection_ids: ids,
        selectable: r.deleted === 0 && ids.some((id) => available.has(id)),
      };
    });
    const bindings: AiBinding[] = bs.map((b) => ({
      context: b.context as AiContext,
      stage: b.stage as AiStage,
      preset_id: b.preset_id === null ? null : String(b.preset_id),
      revision: Number(b.revision),
    }));
    return { settings_revision: Number(v[0]?.revision ?? 0), connections, presets, bindings };
  }
  /** Validate the entire snapshot inside one optimistic writer transaction, including referenced rows.
   * Retry unrelated concurrent edits; an entity's own stale revision must still fail. */
  private async change<T>(prepare: (s: AiSettingsView) => Promise<Edit<T>> | Edit<T>): Promise<T> {
    for (let tries = 0; tries < 3; tries++) {
      const state = await this.read();
      const edit = await prepare(state);
      try {
        await this.db.tx(
          [
            ...edit.statements,
            {
              sql: `INSERT INTO ai_settings_versions(user_id,revision) VALUES(?,1)
            ON CONFLICT(user_id) DO UPDATE SET revision=revision+1`,
              args: [this.user],
            },
          ],
          { sql: `${CURRENT}=?`, args: [this.user, state.settings_revision] },
        );
        return edit.value;
      } catch (e) {
        if (!(e instanceof DbError && e.guard)) throw e;
      }
    }
    return conflict();
  }
  private async secretRow(id: string, rev: number, key: string): Promise<Stmt> {
    const active = this.options.key;
    if (!active || !Number.isSafeInteger(active.version) || active.version < 1 || !active.secret) {
      throw new HttpError(503, "ai_key_unavailable", "AI credential storage is not configured.");
    }
    let encrypted: string;
    try {
      encrypted = await seal(active.secret, aiCredentialPurpose(this.user, id, rev, active.version), key);
    } catch {
      throw new HttpError(503, "ai_key_unavailable", "AI credential storage is not configured.");
    }
    return {
      sql: `INSERT INTO ai_credentials(user_id,connection_id,credential_revision,key_version,ciphertext)
      VALUES(?,?,?,?,?) ON CONFLICT(user_id,connection_id) DO UPDATE SET credential_revision=excluded.credential_revision,
      key_version=excluded.key_version,ciphertext=excluded.ciphertext`,
      args: [this.user, id, rev, active.version, encrypted],
    };
  }
  async createConnection(raw: unknown): Promise<AiWriteReceipt> {
    const c = connectionInput(raw, this.options.catalog);
    if (!c.key) invalid();
    const id = crypto.randomUUID();
    const k = await this.secretRow(id, 1, c.key);
    return this.change((s) => {
      if (s.connections.filter((x) => !x.deleted).length >= 64) invalid();
      return {
        statements: [
          {
            sql: `INSERT INTO ai_connections(user_id,id,name,provider,protocol,model,account_id,enabled,revision,
          credential_revision,authorization_generation) VALUES(?,?,?,?,?,?,?,?,1,1,1)`,
            args: [this.user, id, c.name, c.provider, c.protocol, c.model, c.account_id, Number(c.enabled)],
          },
          k,
        ],
        value: { id, revision: 1 },
      };
    });
  }
  async updateConnection(id: string, expected: number, raw: unknown): Promise<AiWriteReceipt> {
    const c = connectionInput(raw, this.options.catalog);
    return this.change(async (s) => {
      const old = live(s.connections, id, expected);
      if ((c.provider !== old.provider || c.account_id !== old.account_id) && !c.key) invalid();
      const keyRev = old.credential_revision + (c.key ? 1 : 0);
      const revoke = Boolean(c.key || (old.enabled && !c.enabled));
      const statements: Stmt[] = [
        {
          sql: `UPDATE ai_connections SET name=?,provider=?,protocol=?,model=?,account_id=?,enabled=?,revision=revision+1,
          credential_revision=?,authorization_generation=authorization_generation+? WHERE user_id=? AND id=?`,
          args: [
            c.name,
            c.provider,
            c.protocol,
            c.model,
            c.account_id,
            Number(c.enabled),
            keyRev,
            Number(revoke),
            this.user,
            id,
          ],
        },
      ];
      if (c.key) statements.push(await this.secretRow(id, keyRev, c.key));
      return { statements, value: { id, revision: expected + 1 } };
    });
  }
  /** Disabling must work even if a model was retired or the write-only key is unavailable. */
  async setConnectionEnabled(id: string, expected: number, enabled: unknown): Promise<AiWriteReceipt> {
    if (typeof enabled !== "boolean") invalid();
    return this.change((s) => {
      const old = live(s.connections, id, expected);
      if (enabled && (!old.key_set || !modelAllowed(this.options.catalog, old))) invalid();
      return {
        statements: [
          {
            sql: `UPDATE ai_connections SET enabled=?,revision=revision+1,authorization_generation=authorization_generation+?
          WHERE user_id=? AND id=?`,
            args: [Number(enabled), Number(old.enabled && !enabled), this.user, id],
          },
        ],
        value: { id, revision: old.revision + 1 },
      };
    });
  }
  async deleteConnection(id: string, expected: number, expectedSettingsRevision: number): Promise<AiWriteReceipt> {
    return this.change((s) => {
      const c = live(s.connections, id, expected);
      if (revision(expectedSettingsRevision, 0) !== s.settings_revision) conflict();
      return {
        statements: [
          {
            sql: `UPDATE ai_connections SET enabled=0,deleted=1,revision=revision+1,authorization_generation=authorization_generation+1
          WHERE user_id=? AND id=?`,
            args: [this.user, id],
          },
          { sql: "DELETE FROM ai_credentials WHERE user_id=? AND connection_id=?", args: [this.user, id] },
        ],
        value: { id, revision: c.revision + 1 },
      };
    });
  }
  private writePreset(id: string, expected: number | null, raw: unknown): Promise<AiWriteReceipt> {
    const p = presetInput(raw);
    return this.change((s) => {
      const old = expected === null ? undefined : live(s.presets, id, expected);
      if (!old && s.presets.filter((x) => !x.deleted).length >= 64) invalid();
      // Existing tombstones may be retained or removed but cannot be newly selected.
      if (
        p.connection_ids.some(
          (cid) => !s.connections.some((c) => c.id === cid && (!c.deleted || old?.connection_ids.includes(cid))),
        )
      )
        invalid();
      const statements: Stmt[] = old
        ? [
            {
              sql: "UPDATE ai_presets SET name=?, revision=revision+1 WHERE user_id=? AND id=?",
              args: [p.name, this.user, id],
            },
            { sql: "DELETE FROM ai_preset_routes WHERE user_id=? AND preset_id=?", args: [this.user, id] },
          ]
        : [{ sql: "INSERT INTO ai_presets(user_id,id,name,revision) VALUES(?,?,?,1)", args: [this.user, id, p.name] }];
      for (const [pos, cid] of p.connection_ids.entries()) {
        statements.push({
          sql: "INSERT INTO ai_preset_routes(user_id,preset_id,position,connection_id) VALUES(?,?,?,?)",
          args: [this.user, id, pos, cid],
        });
      }
      return { statements, value: { id, revision: (expected ?? 0) + 1 } };
    });
  }
  async createPreset(raw: unknown) {
    return this.writePreset(crypto.randomUUID(), null, raw);
  }
  async updatePreset(id: string, expected: number, raw: unknown) {
    return this.writePreset(id, revision(expected, 1), raw);
  }
  async deletePreset(id: string, expected: number, expectedSettingsRevision: number): Promise<AiWriteReceipt> {
    return this.change((s) => {
      const p = live(s.presets, id, expected);
      if (revision(expectedSettingsRevision, 0) !== s.settings_revision) conflict();
      return {
        statements: [
          {
            sql: "UPDATE ai_presets SET deleted=1,revision=revision+1 WHERE user_id=? AND id=?",
            args: [this.user, id],
          },
        ],
        value: { id, revision: p.revision + 1 },
      };
    });
  }
  /** Bind one stage, or atomically set/clear all three in one context. Absent binding revision = 0. */
  async setBindings(context: unknown, raw: unknown): Promise<AiBinding[]> {
    if (!includes(AI_CONTEXTS, context) || !Array.isArray(raw) || ![1, AI_STAGES.length].includes(raw.length))
      invalid();
    const assignments: AiBindingChange[] = raw.map((x) => {
      const d = fields(x, ["stage", "preset_id", "expected_revision"]);
      if (!includes(AI_STAGES, d.stage)) invalid();
      return {
        stage: d.stage,
        preset_id: d.preset_id === null ? null : entityId(d.preset_id),
        expected_revision: revision(d.expected_revision, 0),
      };
    });
    if (new Set(assignments.map((x) => x.stage)).size !== assignments.length) invalid();
    return this.change((s) => {
      const bindings = assignments.map((a) => {
        const previous = s.bindings.find((b) => b.stage === a.stage && b.context === context);
        if ((previous?.revision ?? 0) !== a.expected_revision) conflict();
        if (a.preset_id !== null && !s.presets.some((p) => p.id === a.preset_id && p.selectable)) invalid();
        return { context, stage: a.stage, preset_id: a.preset_id, revision: a.expected_revision + 1 };
      });
      return {
        statements: bindings.map((b) => ({
          sql: `INSERT INTO ai_bindings(user_id,context,stage,preset_id,revision) VALUES(?,?,?,?,?)
          ON CONFLICT(user_id,context,stage) DO UPDATE SET preset_id=excluded.preset_id,revision=excluded.revision`,
          args: [this.user, context, b.stage, b.preset_id, b.revision],
        })),
        value: bindings,
      };
    });
  }
}
