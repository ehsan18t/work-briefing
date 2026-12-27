// Google: sign-in, the source connection, the job's token broker, and live pickers.
import { type SourcePublication, sameGoogleScopes, sourcePublication } from "./ai_source_publication.ts";
import { type Reader, readBoundedGoogleResponse } from "./ai_transcript_source_google.ts";
import { fromB64url, open, seal } from "./crypto.ts";
import { type Db, num, str } from "./db.ts";
import { HttpError } from "./http.ts";
import { now, type User } from "./users.ts";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const SIGNIN_SCOPES = ["openid", "email", "profile"];

export function redirectUri(env: Env, req: Request): string {
  const origin = new URL(req.url).origin;
  const local = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);
  return `${local ? origin : env.APP_URL}/auth/google/callback`;
}

export function authUrl(
  env: Env,
  req: Request,
  o: { scopes: string[]; state: string; challenge: string; offline: boolean; hint?: string },
): string {
  const p = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(env, req),
    response_type: "code",
    scope: o.scopes.join(" "),
    state: o.state,
    code_challenge: o.challenge,
    code_challenge_method: "S256",
    include_granted_scopes: "true",
  });
  if (o.offline) {
    p.set("access_type", "offline");
    p.set("prompt", "consent");
  } else {
    p.set("prompt", "select_account");
  }
  if (o.hint) p.set("login_hint", o.hint);
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

type TokenResponse = {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
  error?: string;
};

async function tokenCall(
  params: Record<string, string>,
  reader: Reader = (url, init) => fetch(url, init),
): Promise<TokenResponse> {
  const res = await reader(TOKEN_URL, {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  if (res.redirected || (res.url && res.url !== TOKEN_URL))
    throw new HttpError(502, "google", "Google sign-in did not complete.");
  const data = JSON.parse(await readBoundedGoogleResponse(res, 65536)) as TokenResponse;
  if (!res.ok) return { error: data.error ?? `http_${res.status}` };
  return data;
}

export function refreshGoogleGrant(env: Env, refresh: string, reader?: Reader) {
  return tokenCall(
    {
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refresh,
      grant_type: "refresh_token",
    },
    reader,
  );
}

export type Identity = { sub: string; email: string; verified: boolean; name: string };

/** The ID token arrives straight from Google's token endpoint over TLS (OIDC Core 3.1.3.7). */
function identity(idToken: string, clientId: string): Identity {
  const part = idToken.split(".")[1] ?? "";
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(new TextDecoder().decode(fromB64url(part))) as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "bad_token", "Google's ID token could not be decoded.");
  }
  const aud = claims.aud;
  if (aud !== clientId || !["https://accounts.google.com", "accounts.google.com"].includes(String(claims.iss)))
    throw new HttpError(400, "bad_token", "Google's answer was not for this app.");
  if (typeof claims.sub !== "string" || !claims.sub.trim()) {
    throw new HttpError(400, "bad_token", "Google's ID token is missing a subject identifier.");
  }
  return {
    sub: claims.sub,
    email: String(claims.email ?? "").toLowerCase(),
    verified: claims.email_verified === true,
    name: String(claims.name ?? ""),
  };
}

export async function exchange(
  env: Env,
  req: Request,
  code: string,
  verifier: string,
): Promise<{ who: Identity; refresh: string; scopes: string; access: string }> {
  const t = await tokenCall({
    code,
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    redirect_uri: redirectUri(env, req),
    grant_type: "authorization_code",
    code_verifier: verifier,
  });
  if (t.error || !t.id_token) throw new HttpError(400, "google", "Google sign-in did not complete. Try again.");
  return {
    who: identity(t.id_token, env.GOOGLE_CLIENT_ID),
    refresh: t.refresh_token ?? "",
    scopes: t.scope ?? "",
    access: t.access_token ?? "",
  };
}

/** Google sources' read positions. A different account must not resume the old one's. */
const GOOGLE_CURSORS = [
  "last_sync_gmail",
  "last_sync_chat",
  "last_sync_drive",
  "chat_users",
  "pending_google:chat",
  "pending_google:drive",
  "pending_google:calendar",
];
/** A new account also gets the first-run backfill again (jobs/refresh.py INITIAL_CURSORS). */
const GOOGLE_MARKERS = ["last_sync_gmail", "last_sync_chat", "last_sync_drive"].map((c) => `initial_backfill:${c}`);

// Shared with the hosted snapshot's connectors/calendar.py. Before the first
// switch, preserve the original calendar keys and their notification receipts.
export const CALENDAR_PREFIX =
  "COALESCE((SELECT 'calendar@' || value || ':' FROM sync_state WHERE key = 'calendar_epoch'), '')";
export const CURRENT_CALENDAR = `instr(source_key, ${CALENDAR_PREFIX}) = 1`;

export async function saveConnection(
  env: Env,
  ws: Db,
  user: User,
  refresh: string,
  scopes: string,
  email: string,
  switching = false,
  observed?: { email: string; generation: number },
  access = "",
  publication: SourcePublication = sourcePublication(env),
) {
  const expected = observed ?? (await connection(ws));
  const sealed = await seal(env.APP_KEY, `google:${user.id}`, refresh);
  const hasMeetingBriefs = Boolean(
    await ws.one("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meeting_briefs'"),
  );
  const change = await publication.beginChange(ws, user);
  await ws.tx(
    [
      // Compare inside the transaction, before replacing the account. A same-account
      // reconnect changes the token generation, not the calendar baseline.
      {
        sql: `INSERT INTO sync_state(key, value)
            SELECT 'calendar_epoch', lower(hex(randomblob(16))) FROM google_connection
            WHERE id = 1 AND email <> '' AND email <> ?
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        args: [email],
      },
      // A manual pull carries this receipt rather than a Google generation.
      // Invalidate old pulls even if they changed only RSVP tasks, not sync_state.
      {
        sql: `INSERT INTO meta(key, value)
            SELECT 'snapshot_write_token', lower(hex(randomblob(16))) FROM google_connection
            WHERE id = 1 AND email <> '' AND email <> ?
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        args: [email],
      },
      // Clear cached pre-meeting briefs on any account change regardless of the switching flag.
      ...(hasMeetingBriefs
        ? [
            {
              sql: `DELETE FROM meeting_briefs
                    WHERE EXISTS (SELECT 1 FROM google_connection WHERE id = 1 AND email <> '' AND email <> ?)`,
              args: [email],
            },
          ]
        : []),
      {
        sql: "UPDATE google_connection SET refresh_token_enc = ?, scopes = ?, email = ?, generation = generation + 1, connected_at = ?, status = 'connected' WHERE id = 1",
        args: [sealed, scopes, email, now()],
      },
      ...(switching
        ? [
            {
              sql: `DELETE FROM sync_state WHERE key IN (${[...GOOGLE_CURSORS, ...GOOGLE_MARKERS].map(() => "?").join(", ")})`,
              args: [...GOOGLE_CURSORS, ...GOOGLE_MARKERS],
            },
          ]
        : []),
    ],
    {
      sql: "EXISTS (SELECT 1 FROM google_connection WHERE id = 1 AND generation = ? AND email = ?)",
      args: [expected.generation, expected.email],
    },
  );
  await publication.bind(change, { access, scopes, sealed, generation: expected.generation + 1 });
}

export async function disconnect(env: Env, ws: Db, user: User): Promise<void> {
  const row = await ws.one("SELECT refresh_token_enc, generation FROM google_connection WHERE id = 1");
  await sourcePublication(env).beginChange(ws, user);
  if (!row) return;
  const enc = str(row.refresh_token_enc);
  if (enc) {
    try {
      const token = await open(env.APP_KEY, `google:${user.id}`, enc);
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: "POST" });
    } catch {
      // Revocation is best effort; still disconnect this generation locally.
    }
  }
  // Invalidate old runs without clearing a newer connection saved during revocation.
  await ws.run(
    "UPDATE google_connection SET refresh_token_enc = NULL, scopes = '', generation = generation + 1, status = 'disconnected' WHERE id = 1 AND generation = ?",
    [num(row.generation)],
  );
}

export async function connection(ws: Db) {
  const row = await ws.one(
    "SELECT scopes, email, generation, connected_at, status FROM google_connection WHERE id = 1",
  );
  return {
    status: str(row?.status) || "disconnected",
    email: str(row?.email),
    scopes: str(row?.scopes).split(" ").filter(Boolean),
    generation: num(row?.generation),
    connected_at: str(row?.connected_at),
  };
}

/** A fresh access token from the stored refresh token. Never returns the refresh token. */
export async function accessToken(
  env: Env,
  ws: Db,
  user: User,
): Promise<{ access_token: string; expires_at: number; generation: number; scopes: string }> {
  const row = await ws.one("SELECT refresh_token_enc, generation, status, scopes FROM google_connection WHERE id = 1");
  if (!row || str(row.status) !== "connected" || !str(row.refresh_token_enc))
    throw new HttpError(409, "needs_reconnection", "Connect Google on the website.");
  const generation = num(row.generation);
  const refresh = await open(env.APP_KEY, `google:${user.id}`, str(row.refresh_token_enc));
  const t = await refreshGoogleGrant(env, refresh);
  if (t.error === "invalid_grant" || (t.scope !== undefined && !sameGoogleScopes(t.scope, str(row.scopes)))) {
    await sourcePublication(env).beginChange(ws, user);
  }
  if (t.error === "invalid_grant") {
    await ws.run("UPDATE google_connection SET status = 'needs_reconnection' WHERE id = 1 AND generation = ?", [
      generation,
    ]);
    throw new HttpError(409, "needs_reconnection", "Google access was revoked or expired. Reconnect Google.");
  }
  if (t.error || !t.access_token) throw new HttpError(502, "google", "Google did not return an access token.");
  return {
    access_token: t.access_token,
    expires_at: Math.floor(Date.now() / 1000) + (t.expires_in ?? 3600) - 60,
    generation,
    scopes: t.scope ?? str(row.scopes),
  };
}

export type Option = { value: string; label: string; detail?: string };

async function gget(url: string, token: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401 || res.status === 403)
    throw new HttpError(
      409,
      "needs_reconnection",
      "Google refused this listing. Reconnect Google with this source on.",
    );
  if (!res.ok) throw new HttpError(502, "google", `Google returned ${res.status}.`);
  return (await res.json()) as Record<string, unknown>;
}

/** Live pickers for calendars, Chat spaces and Drive folders. */
export async function options(env: Env, ws: Db, user: User, kind: string, q: string): Promise<Option[]> {
  const { access_token: token } = await accessToken(env, ws, user);
  if (kind === "calendars") {
    const data = await gget("https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=250", token);
    return ((data.items as Record<string, unknown>[]) ?? []).map((c) => ({
      value: c.primary ? "primary" : String(c.id),
      label: String(c.summaryOverride ?? c.summary ?? c.id),
      ...(c.primary ? { detail: "primary" } : {}),
    }));
  }
  if (kind === "spaces") {
    const out: Option[] = [];
    let page = "";
    for (let i = 0; i < 5; i++) {
      const data = await gget(
        `https://chat.googleapis.com/v1/spaces?pageSize=1000&filter=${encodeURIComponent('spaceType = "SPACE" OR spaceType = "GROUP_CHAT"')}${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`,
        token,
      );
      for (const s of (data.spaces as Record<string, unknown>[]) ?? []) {
        const name = String(s.displayName ?? "").trim();
        const id = String(s.name ?? "");
        const isGroup = s.spaceType === "GROUP_CHAT";
        // Skip Google Meet continuous meeting chats (always UNTHREADED_MESSAGES spaces),
        // unnamed ad-hoc group chats, and 1-person notification bot group chats.
        if (!name || !id) continue;
        if (s.spaceThreadingState === "UNTHREADED_MESSAGES") continue;
        const mc = (s.membershipCount as Record<string, unknown> | undefined) ?? {};
        const humans = Number(mc.joinedDirectHumanUserCount ?? 0);
        const groups = Number(mc.joinedGroupCount ?? 0);
        if (isGroup && humans <= 1 && groups === 0) continue;
        out.push({
          value: name,
          label: `${name} (${isGroup ? "Group chat" : "Space"})`,
          detail: id,
        });
      }
      page = String(data.nextPageToken ?? "");
      if (!page) break;
    }
    return out.filter((o) => o.value).sort((a, b) => a.label.localeCompare(b.label));
  }
  if (kind === "folders") {
    const safe = q.replace(/['\\]/g, "").slice(0, 80);
    const query = `mimeType = 'application/vnd.google-apps.folder' and trashed = false${safe ? ` and name contains '${safe}'` : ""}`;
    const data = await gget(
      `https://www.googleapis.com/drive/v3/files?pageSize=100&orderBy=modifiedTime desc&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true&q=${encodeURIComponent(query)}`,
      token,
    );
    return ((data.files as Record<string, unknown>[]) ?? []).map((f) => ({
      value: String(f.id),
      label: String(f.name),
    }));
  }
  throw new HttpError(404, "not_found", "Unknown picker.");
}
