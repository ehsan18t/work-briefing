// The control database: users, sessions, keys, runner repositories. Provisioning of workspaces.
import { secret, sha256 } from "./crypto.ts";
import { Db, type Row, str } from "./db.ts";
import { HttpError } from "./http.ts";
import { migrations } from "./migrations.gen.ts";
import { DEFAULTS, validate } from "./settings.ts";

export type User = {
  id: string;
  email: string;
  name: string;
  db_name: string;
  db_url: string;
  google_sub: string;
  job_key_at: string;
  bot_key_at: string;
  db_token_at: string;
  db_token_expires: string;
  last_scheduled_day: string;
};

export const SESSION_DAYS = 30;

export function now(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

export function control(env: Env): Db {
  return new Db(env.CONTROL_DB_URL, env.TURSO_GROUP_TOKEN);
}

export function workspace(env: Env, user: User): Db {
  return new Db(user.db_url, env.TURSO_GROUP_TOKEN);
}

export function toUser(r: Row): User {
  return {
    id: str(r.id),
    email: str(r.email),
    name: str(r.name),
    db_name: str(r.db_name),
    db_url: str(r.db_url),
    google_sub: str(r.google_sub),
    job_key_at: str(r.job_key_at),
    bot_key_at: str(r.bot_key_at),
    db_token_at: str(r.db_token_at),
    db_token_expires: str(r.db_token_expires),
    last_scheduled_day: str(r.last_scheduled_day),
  };
}

export async function migrate(db: Db, kind: "control" | "workspace"): Promise<string[]> {
  await db.run(
    "CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
  );
  const done = new Set((await db.all("SELECT version FROM _migrations")).map((r) => Number(r.version)));
  const applied: string[] = [];
  for (const m of migrations[kind]) {
    if (done.has(m.version)) continue;
    await db.tx([
      ...m.statements.map((sql) => ({ sql })),
      { sql: "INSERT INTO _migrations(version, name, applied_at) VALUES (?, ?, ?)", args: [m.version, m.name, now()] },
    ]);
    applied.push(m.name);
  }
  return applied;
}

async function platform(
  env: Env,
  method: string,
  path: string,
  body?: unknown,
  completedRotation = false,
): Promise<Record<string, unknown>> {
  const url = `https://api.turso.tech/v1/organizations/${env.TURSO_ORG}${path}`;
  const res = await fetch(url, {
    ...(completedRotation ? { redirect: "error" as const } : {}),
    method,
    headers: { Authorization: `Bearer ${env.TURSO_PLATFORM_TOKEN}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (
    !res.ok ||
    (completedRotation &&
      ((res.status !== 200 && res.status !== 204) ||
        res.redirected ||
        (!!res.url && res.url !== url) ||
        res.headers.has("Location")))
  )
    throw new HttpError(502, "turso", `Turso returned ${res.status}.`);
  // Some calls, such as rotate, answer with an empty body.
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as Record<string, unknown>;
}

/** A token for one workspace database: what the user's runner repository stores. */
export const DB_TOKEN_DAYS = 90;

/**
 * A token for one workspace database, which the user's runner repository stores. It expires
 * after DB_TOKEN_DAYS. With `revokeOthers`, every earlier token for this database stops working
 * first; the Worker's own group token is not affected (checked against Turso on 2026-12-09).
 */
export async function mintDatabaseToken(
  env: Env,
  user: User,
  revokeOthers = false,
): Promise<{ token: string; expires: string }> {
  const db = encodeURIComponent(user.db_name);
  if (revokeOthers) {
    const c = control(env);
    const blocked = () =>
      new HttpError(
        409,
        "database_revoke_blocked",
        "Revoke all is blocked while database credentials protect hosted transcript recovery or a previous rotation is unresolved. Use New token without revoking, or ask the deployment operator to reconcile first.",
      );
    // Claim in the same Control write domain as staged installation evidence, before any
    // request to Turso. No migration/unique claim means no destructive platform request.
    if (!(await c.one("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='ai_hosted_policy_rotation_fence'")))
      throw blocked();
    const nonce = crypto.randomUUID();
    const claim = await c.one(
      `INSERT INTO ai_hosted_database_rotation(owner_id,generation,nonce,pending)
       SELECT u.id,1,?,1 FROM users u WHERE (u.id,u.db_name,u.db_url)=(?,?,?)
       AND NOT EXISTS(SELECT 1 FROM users z WHERE z.id<>u.id AND lower(z.db_name)=lower(u.db_name))
       AND NOT EXISTS(SELECT 1 FROM ai_hosted_installation_policy e JOIN users x ON x.id=e.owner_id
         WHERE e.owner_id=u.id OR lower(x.db_name)=lower(u.db_name))
       ON CONFLICT(owner_id) DO UPDATE SET generation=generation+1,nonce=excluded.nonce,pending=1
       WHERE pending=0 RETURNING owner_id,nonce`,
      [nonce, user.id, user.db_name, user.db_url],
    );
    if (claim?.owner_id !== user.id || claim.nonce !== nonce) throw blocked();
    // A lost/rejected ACK may mean the token was revoked. Do not remove the rotation
    // fence, repeat the external operation or give hosted installation a false success.
    try {
      await platform(env, "POST", `/databases/${db}/auth/rotate`, undefined, true);
      const done = await c.one(
        "UPDATE ai_hosted_database_rotation SET pending=0 WHERE (owner_id,nonce,pending)=(?,?,1) RETURNING owner_id",
        [user.id, nonce],
      );
      if (done?.owner_id !== user.id) throw blocked();
    } catch {
      throw blocked();
    }
  }
  const out = await platform(
    env,
    "POST",
    `/databases/${db}/auth/tokens?expiration=${DB_TOKEN_DAYS}d&authorization=full-access`,
  );
  const expires = new Date(Date.now() + DB_TOKEN_DAYS * 86_400_000).toISOString().slice(0, 10);
  await control(env).run("UPDATE users SET db_token_at = ?, db_token_expires = ? WHERE id = ?", [
    now(),
    expires,
    user.id,
  ]);
  return { token: String(out.jwt), expires };
}

export function allowed(env: Env, email: string): boolean {
  const list = (env.ALLOWED_EMAILS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(email.toLowerCase());
}

/** Creates the user's workspace database and the user row. Only for allowlisted emails. */
export async function provision(env: Env, email: string, name: string, sub: string | null): Promise<User> {
  const id = crypto.randomUUID();
  const dbName = `wb-u-${id.slice(0, 8)}`;
  const created = await platform(env, "POST", "/databases", { name: dbName, group: env.TURSO_GROUP });
  const host = String((created.database as Record<string, unknown>).Hostname);
  const url = `https://${host}`;
  const ws = new Db(url, env.TURSO_GROUP_TOKEN);
  await migrate(ws, "workspace");
  const settings = validate({ ...DEFAULTS, user: { ...DEFAULTS.user, name, email } });
  await ws.run("INSERT OR IGNORE INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, ?)", [
    JSON.stringify(settings),
    now(),
  ]);
  const db = control(env);
  await db.run(
    "INSERT INTO users(id, email, google_sub, name, db_name, db_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, email.toLowerCase(), sub, name, dbName, url, now()],
  );
  const row = await db.one("SELECT * FROM users WHERE id = ?", [id]);
  if (!row) throw new HttpError(500, "internal", "The new user could not be read back.");
  return toUser(row);
}

export async function userBySession(env: Env, token: string): Promise<User | null> {
  if (!token) return null;
  const row = await control(env).one(
    "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.hash = ? AND julianday(s.expires_at) > julianday(?)",
    [await sha256(token), new Date().toISOString()],
  );
  return row ? toUser(row) : null;
}

export async function createSession(env: Env, userId: string): Promise<string> {
  const token = secret("wbs");
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
  await control(env).many([
    { sql: "DELETE FROM sessions WHERE julianday(expires_at) < julianday(?)", args: [new Date().toISOString()] },
    {
      sql: "INSERT INTO sessions(hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      args: [await sha256(token), userId, now(), expires],
    },
  ]);
  return token;
}

export async function endSession(env: Env, token: string): Promise<void> {
  if (token) await control(env).run("DELETE FROM sessions WHERE hash = ?", [await sha256(token)]);
}

/** Bot keys (wbb_) and job keys (wbj_) are stored only as hashes. */
export async function userByKey(env: Env, kind: "job" | "bot", key: string): Promise<User | null> {
  const prefix = kind === "job" ? "wbj_" : "wbb_";
  if (!key.startsWith(prefix)) return null;
  const column = kind === "job" ? "job_key_hash" : "bot_key_hash";
  const row = await control(env).one(`SELECT * FROM users WHERE ${column} = ?`, [await sha256(key)]);
  return row ? toUser(row) : null;
}

export async function rotateKey(env: Env, user: User, kind: "job" | "bot"): Promise<string> {
  const key = secret(kind === "job" ? "wbj" : "wbb");
  const [hash, at] = kind === "job" ? ["job_key_hash", "job_key_at"] : ["bot_key_hash", "bot_key_at"];
  await control(env).run(`UPDATE users SET ${hash} = ?, ${at} = ? WHERE id = ?`, [await sha256(key), now(), user.id]);
  return key;
}

/** Turns bot access off: the current key stops working and no new one is made. */
export async function disableBotKey(env: Env, user: User): Promise<void> {
  await control(env).run("UPDATE users SET bot_key_hash = NULL, bot_key_at = NULL WHERE id = ?", [user.id]);
}
