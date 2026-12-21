// Authenticated owner publication, independent of run readiness. No provider or job capability.
// Public inputs are only a full settings replacement or a single fixed-format Drive ID.
import { isHostedEnrolled, notFound, type Owner } from "./ai_runtime.ts";
import { type SourcePolicyMaterial, TranscriptAuthorityStore } from "./ai_transcript_authority.ts";
import {
  driveId,
  isCurrentDriveTranscript,
  type Reader,
  readDrivePermissionId,
} from "./ai_transcript_source_google.ts";
import { open, sha256 } from "./crypto.ts";
import { type Db, str } from "./db.ts";
import { refreshGoogleGrant } from "./google.ts";
import { HttpError, json } from "./http.ts";
import { GOOGLE_SCOPES, type Settings, validate } from "./settings.ts";
import { control, type User } from "./users.ts";

type Installed = Owner & { dbUrl: string; generation: number; controlDb: Db; workspaceDb: Db };
// All these facts are projected from one exact Control authority head, not supplied by
// the runner. Its ticket/generation must also be compared again in the final CAS.
export type CurrentSourceMaterial = Owner & {
  sourceId: string;
  sourceRevision: string;
  driveVersion: string;
  folderId: string;
  googleTicket: string;
  googleGrantEnc: string;
  googleScopes: string;
};
type SourcePorts = ConstructorParameters<typeof TranscriptAuthorityStore>[1];
const now = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const bad = () => new HttpError(409, "source_unavailable", "Hosted transcript verification is unavailable.");
const fence = async <T>(operation: Promise<T>): Promise<T> => {
  try {
    return await operation;
  } catch (err) {
    if (err instanceof Error && err.message.includes("Reconcile or cancel the pending hosted apply first"))
      throw new HttpError(
        409,
        "hosted_apply_pending",
        "Reconcile or cancel the pending hosted run before changing settings or the Google connection.",
      );
    throw err;
  }
};
const ids = (p: Owner) => [p.ownerId, p.workspaceId];
const scopeSet = (s: string) => [...new Set(s.split(" ").filter(Boolean))].sort().join(" ");
export const sameGoogleScopes = (a: string, b: string) => scopeSet(a) === scopeSet(b);
const scoped = (s: string) => GOOGLE_SCOPES.drive_transcripts?.every((x) => s.split(" ").includes(x));
const live = `FROM users u JOIN ai_runtime_workspaces w ON w.owner_id=u.id AND w.enabled=1
 JOIN ai_hosted_installations i ON i.workspace_id=w.workspace_id
 WHERE (u.id,w.workspace_id,u.db_url,i.generation)=(?,?,?,?) AND i.valid_until_ms>${now}`;
export function sourcePublication(
  env: Env,
  readIdentity: (env: Env) => Promise<Installed | null> = async () => null,
  google: Reader = (url, init) => fetch(url, init),
) {
  const db = () => control(env);
  // Lifecycle handling uses Control even when execution is OFF or local enrollment has
  // been removed. An uncertain DB lookup must NOT authorize an ordinary mutation.
  async function tracked(ws: Db, user: User): Promise<Owner | null> {
    if (!env.CONTROL_DB_URL) {
      // An isolated legacy caller without a Control binding cannot have an authenticated
      // hosted installation. Never apply this exception to an actual session/user.
      if (user.db_url || (await isHostedEnrolled(ws, user.id))) throw bad();
      return null;
    }
    const c = db();
    const schemas = await c.all(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('ai_hosted_installations','ai_transcript_owner_heads','ai_hosted_google_bindings')",
    );
    // Only a genuinely installed tenant or one with prior protected state needs the
    // cross-store mutation protocol. No old-schema workspace adoption or bootstrap.
    const tables = ["ai_hosted_installations", "ai_transcript_owner_heads", "ai_hosted_google_bindings"].filter((t) =>
      schemas.some((r) => r.name === t),
    );
    if (!tables.length) return null;
    const rows = await c.all(
      `SELECT w.workspace_id,u.db_url FROM ai_runtime_workspaces w JOIN users u ON u.id=w.owner_id WHERE w.owner_id=?
       AND (${tables.map((t) => `EXISTS(SELECT 1 FROM ${t} x WHERE x.workspace_id=w.workspace_id)`).join(" OR ")}) LIMIT 2`,
      [user.id],
    );
    if (!rows.length) return null;
    if (rows.length !== 1 || rows[0]?.db_url !== user.db_url || typeof rows[0]?.workspace_id !== "string") throw bad();
    return { ownerId: user.id, workspaceId: rows[0].workspace_id };
  }
  async function installed(p: Owner) {
    const a = await readIdentity(env);
    if (!a || a.ownerId !== p.ownerId || a.workspaceId !== p.workspaceId) return null;
    const row = await a.controlDb.one(
      `SELECT w.authorization_generation AS auth_gen,i.valid_until_ms AS until ${live}
       AND (SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN
         ('ai_hosted_google_bindings','ai_hosted_source_policy','ai_transcript_owner_heads','ai_verified_transcripts',
         'ai_preview_authority_heads','ai_runtime_source_heads','ai_hosted_apply_permits'))=7`,
      [...ids(p), a.dbUrl, a.generation],
    );
    if (!row || typeof row.auth_gen !== "number" || typeof row.until !== "number") return null;
    const ws = a.workspaceDb;
    if (!(await isHostedEnrolled(ws, p.ownerId, p.workspaceId))) return null;
    return { ...a, authGen: row.auth_gen, until: row.until, db: ws };
  }
  async function currentGrant(p: Owner, a: NonNullable<Awaited<ReturnType<typeof installed>>>) {
    const b = await a.controlDb.one(
      "SELECT ticket,account_id,grant_sha,scopes_sha,google_generation FROM ai_hosted_google_bindings WHERE (owner_id,workspace_id,install_generation,auth_generation)=(?,?,?,?)",
      [...ids(p), a.generation, a.authGen],
    );
    if (!b || !driveId(b.account_id)) return null;
    const w = await a.db.one(
      "SELECT refresh_token_enc,scopes FROM google_connection WHERE id=1 AND status='connected' AND generation=?",
      [b.google_generation ?? null],
    );
    if (!w || typeof w.refresh_token_enc !== "string" || typeof w.scopes !== "string" || !scoped(w.scopes)) return null;
    if ((await sha256(w.refresh_token_enc)) !== b.grant_sha || (await sha256(scopeSet(w.scopes))) !== b.scopes_sha)
      return null;
    return { ticket: str(b.ticket), accountId: b.account_id, enc: w.refresh_token_enc, scopes: w.scopes };
  }
  // Rotating this opaque ticket atomically expires all previously published sources
  // (0015 triggers); 0012 prevents the write while protected apply is still in-flight.
  async function rotate(p: Owner, c = db()) {
    const ticket = crypto.randomUUID();
    const r = await c.one(
      `INSERT INTO ai_hosted_google_bindings(owner_id,workspace_id,ticket) VALUES(?,?,?)
      ON CONFLICT(workspace_id) DO UPDATE SET ticket=excluded.ticket,account_id=NULL,grant_sha=NULL,scopes_sha=NULL,google_generation=NULL,install_generation=NULL,auth_generation=NULL,grant_enc=NULL,grant_scopes=NULL
      WHERE owner_id=excluded.owner_id RETURNING ticket`,
      [...ids(p), ticket],
    );
    if (r?.ticket !== ticket) throw bad();
    return ticket;
  }
  // One approved grant refresh per request even if two outbound candidates are tried.
  // The access token may be reused only for the exact, unchanged grant; each candidate
  // must independently read fresh Drive metadata. The service is request-local.
  let refreshed: { key: string; token: Promise<{ access: string; until: number } | null> } | undefined;
  async function current(m: CurrentSourceMaterial): Promise<boolean> {
    const { ownerId, workspaceId, googleTicket, googleGrantEnc, googleScopes } = m;
    if (
      !ownerId ||
      !workspaceId ||
      !/^[a-z0-9-]{36}$/.test(googleTicket) ||
      !googleGrantEnc ||
      googleGrantEnc.length > 16384 ||
      !scoped(googleScopes) ||
      googleScopes.length > 8192 ||
      !driveId(m.sourceId)
    )
      return false;
    try {
      const key = JSON.stringify([ownerId, workspaceId, googleTicket, googleGrantEnc, googleScopes]);
      if (refreshed && refreshed.key !== key) return false;
      if (!refreshed)
        refreshed = {
          key,
          token: (async () => {
            const refresh = await open(env.APP_KEY, `google:${ownerId}`, googleGrantEnc),
              started = Date.now();
            const t = await refreshGoogleGrant(env, refresh, google);
            if (
              t.error ||
              !t.access_token ||
              (t.scope !== undefined && !sameGoogleScopes(t.scope, googleScopes)) ||
              typeof t.expires_in !== "number" ||
              !Number.isSafeInteger(t.expires_in) ||
              t.expires_in < 15 ||
              t.expires_in > 86400
            )
              return null;
            return { access: t.access_token, until: started + t.expires_in * 1000 - 10000 };
          })(),
        };
      const got = await refreshed.token;
      return (
        !!got &&
        Date.now() < got.until &&
        (await isCurrentDriveTranscript(google, got.access, m)) &&
        Date.now() < got.until
      );
    } catch {
      return false;
    }
  }
  const source: Omit<SourcePorts, "workspace"> = {
    google,
    async credentials(p) {
      const a = await installed(p);
      if (!a) return null;
      const b = await currentGrant(p, a);
      if (!b) return null;
      const refresh = await open(env.APP_KEY, `google:${p.ownerId}`, b.enc);
      const t = await refreshGoogleGrant(env, refresh, google);
      if (t.error === "invalid_grant" || (t.scope !== undefined && !sameGoogleScopes(t.scope, b.scopes))) {
        await rotate(p, a.controlDb);
        return null;
      }
      if (t.error || !t.access_token) return null;
      const current = await currentGrant(p, a);
      if (current?.ticket !== b.ticket) return null;
      return { ...p, accountId: b.accountId, token: t.access_token };
    },
    async classify(m: Readonly<SourcePolicyMaterial>) {
      const a = await installed(m);
      if (!a || m.workspaceGeneration !== a.authGen) return null;
      const r = await a.controlDb.one(
        `SELECT project_name,classes_json,stamp,valid_until_ms FROM ai_hosted_source_policy WHERE
       (owner_id,workspace_id,source_id,install_generation,auth_generation,account_sha,folder_id,settings_sha,title_sha,body_sha,drive_version,source_revision)=(?,?,?,?,?,?,?,?,?,?,?,?) AND valid_until_ms>${now}`,
        [
          ...ids(m),
          m.sourceId,
          a.generation,
          a.authGen,
          m.accountSha,
          m.folderId,
          m.settingsSha256,
          m.titleSha256,
          m.bodySha256,
          m.driveVersion,
          m.sourceRevision,
        ],
      );
      if (!r || typeof r.valid_until_ms !== "number") return null;
      const s = await a.db.one(
        "SELECT data_json FROM settings WHERE id=1 AND version=? AND length(CAST(data_json AS BLOB)) BETWEEN 1 AND 524288",
        [m.settingsVersion],
      );
      if (
        typeof s?.data_json !== "string" ||
        (await sha256(s.data_json)) !== m.settingsSha256 ||
        !validate(JSON.parse(s.data_json)).projects.some((v) => v.name === r.project_name)
      )
        return null;
      return {
        material: { ...m },
        stamp: str(r.stamp),
        validUntilMs: Math.min(a.until, r.valid_until_ms),
        inheritedClasses: JSON.parse(str(r.classes_json)),
      };
    },
  };
  const authority = (c: Db) =>
    new TranscriptAuthorityStore(c, {
      ...source,
      workspace: async (p) => {
        const a = await installed(p);
        return a ? { ...p, db: a.db } : null;
      },
    });
  async function verificationInstallation(ws: Db, u: User) {
    const p = await tracked(ws, u),
      a = p && (await installed(p));
    return a && a.dbUrl === u.db_url ? a : null;
  }
  return {
    source,
    current,
    async canVerify(ws: Db, u: User) {
      try {
        return !!(await verificationInstallation(ws, u));
      } catch {
        return false;
      }
    },
    async beginChange(ws: Db, u: User) {
      const p = await tracked(ws, u);
      return p ? { p, ticket: await fence(rotate(p)) } : null;
    },
    async bind(
      change: { p: Owner; ticket: string } | null,
      grant: { access: string; scopes: string; sealed: string; generation: number },
    ) {
      if (!change || !scoped(grant.scopes) || !grant.access) return;
      const { p, ticket } = change,
        a = await installed(p);
      if (!a) return;
      // Never infer a stable Drive identity from an email, ID-token subject, or pre-existing row.
      let accountId: string;
      try {
        accountId = await readDrivePermissionId(google, grant.access);
      } catch {
        return;
      }
      await a.controlDb.one(
        `UPDATE ai_hosted_google_bindings SET account_id=?,grant_sha=?,scopes_sha=?,google_generation=?,install_generation=?,auth_generation=?,grant_enc=?,grant_scopes=?
       WHERE (owner_id,workspace_id,ticket)=(?,?,?) AND account_id IS NULL AND EXISTS(SELECT 1 ${live} AND w.authorization_generation=?) RETURNING ticket`,
        [
          accountId,
          await sha256(grant.sealed),
          await sha256(scopeSet(grant.scopes)),
          grant.generation,
          a.generation,
          a.authGen,
          grant.sealed,
          scopeSet(grant.scopes),
          ...ids(p),
          ticket,
          ...ids(p),
          a.dbUrl,
          a.generation,
          a.authGen,
        ],
      );
    },
    async invalidateSettings(ws: Db, u: User) {
      const p = await tracked(ws, u);
      if (p) await fence(authority(db()).invalidateOwner(p));
    },
    async save(ws: Db, u: User, clean: Settings, write: (normalized: string) => Promise<number>) {
      const p = await tracked(ws, u);
      if (!p) return write(JSON.stringify(clean));
      const a = await installed(p),
        store = authority(a?.controlDb ?? db()),
        b = a && (await currentGrant(p, a));
      if (!a || !b) {
        await fence(store.invalidateOwner(p));
        return write(JSON.stringify(clean));
      }
      let version = 0;
      const ok = await fence(
        store.saveOwnerSettings(p, clean, b.accountId, async (normalized) => {
          if ((await currentGrant(p, a))?.ticket !== b.ticket) throw bad();
          version = await write(normalized);
          return version;
        }),
      );
      if (!ok) throw bad();
      return version;
    },
    async verify(req: Request, u: User, ws: Db) {
      const url = new URL(req.url);
      if (
        req.method !== "POST" ||
        req.url !== `${url.origin}/api/ai/transcripts/verify` ||
        req.headers.has("Authorization")
      )
        throw notFound();
      if (
        req.headers.get("X-Requested-With") !== "briefing" ||
        (req.headers.has("Origin") && req.headers.get("Origin") !== url.origin)
      )
        throw new HttpError(403, "csrf", "Request refused.");
      const a = await verificationInstallation(ws, u);
      if (!a) throw notFound();
      const p = { ownerId: a.ownerId, workspaceId: a.workspaceId };
      const badBody = () => new HttpError(400, "invalid_ai_request", "Send exactly one transcript source ID.");
      if (
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers.get("Content-Type") ?? "") ||
        req.headers.has("Content-Encoding")
      )
        throw badBody();
      const reader = req.body?.getReader();
      if (!reader) throw badBody();
      const bytes = new Uint8Array(512);
      let n = 0;
      try {
        for (;;) {
          const x = await reader.read();
          if (x.done) break;
          if (n + x.value.length > bytes.length) {
            void reader.cancel().catch(() => {});
            throw badBody();
          }
          bytes.set(x.value, n);
          n += x.value.length;
        }
      } finally {
        reader.releaseLock();
      }
      const raw = new TextDecoder().decode(bytes.subarray(0, n)),
        id =
          /^[ \r\n\t]*\{[ \r\n\t]*"source_id"[ \r\n\t]*:[ \r\n\t]*"([A-Za-z0-9_-]{1,200})"[ \r\n\t]*\}[ \r\n\t]*$/.exec(
            raw,
          )?.[1];
      if (!driveId(id)) throw badBody();
      const policy = await a.controlDb.one(
        `SELECT account_sha,settings_sha,project_name,folder_id FROM ai_hosted_source_policy WHERE (owner_id,workspace_id,source_id,install_generation,auth_generation)=(?,?,?,?,?) AND valid_until_ms>${now}`,
        [...ids(p), id, a.generation, a.authGen],
      );
      const verified =
        !!policy &&
        (await authority(a.controlDb).refreshSource(
          { ...p, sourceId: id },
          {
            accountSha: str(policy.account_sha),
            settingsSha: str(policy.settings_sha),
            folderId: str(policy.folder_id),
            project: str(policy.project_name),
          },
        ));
      return json({ status: verified ? "verified" : "not_verifiable" });
    },
  };
}
export type SourcePublication = ReturnType<typeof sourcePublication>;
