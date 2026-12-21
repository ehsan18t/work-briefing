// /auth/*: Google sign-in and the Google source connection, then sessions.
import { type SourcePublication, sourcePublication } from "./ai_source_publication.ts";
import { open, pkceChallenge, seal, secret } from "./crypto.ts";
import { DbError } from "./db.ts";
import { authUrl, connection, exchange, type Identity, SIGNIN_SCOPES, saveConnection } from "./google.ts";
import { cookies, HttpError, redirect, setCookie } from "./http.ts";
import { googleScopes } from "./settings.ts";
import { loadSettings } from "./tasks.ts";
import {
  allowed,
  control,
  createSession,
  endSession,
  provision,
  SESSION_DAYS,
  toUser,
  type User,
  userBySession,
  workspace,
} from "./users.ts";

export const SESSION_COOKIE = "wb_session";
const FLOW_COOKIE = "wb_oauth";

type SwitchConfirmation = {
  uid: string;
  workspace: string;
  before: string;
  generation: number;
  email: string;
  sub: string;
  expires: number;
};

type Flow = {
  state: string;
  verifier: string;
  mode: "signin" | "connect";
  uid: string;
  at: number;
  confirmation?: SwitchConfirmation;
};

function page(title: string, text: string, status = 400): Response {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5"><h1>${esc(title)}</h1><p>${esc(text)}</p><p><a href="/">Back to Work briefing</a></p></body>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

function validFor(confirmation: SwitchConfirmation, user: User): boolean {
  return confirmation.uid === user.id && confirmation.workspace === user.db_url && confirmation.expires > Date.now();
}

async function switchPage(
  env: Env,
  user: User,
  current: Awaited<ReturnType<typeof connection>>,
  who: Identity,
): Promise<Response> {
  const before = current.email;
  const after = who.email;
  const confirmation: SwitchConfirmation = {
    uid: user.id,
    workspace: user.db_url,
    before,
    generation: current.generation,
    email: after,
    sub: who.sub,
    expires: Date.now() + 600_000,
  };
  // Only the opaque page identifier goes into the link. A newer page replaces
  // the cookie, so an older tab cannot approve the newer selection.
  const nonce = secret("sw", 24);
  const sealed = await seal(env.APP_KEY, `google-switch:${nonce}`, JSON.stringify(confirmation));
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>A different Google account</title><body style="font-family:system-ui;max-width:34rem;margin:4rem auto;padding:0 1rem;line-height:1.5"><h1>A different Google account</h1><p>Your sources were read from <b>${esc(before)}</b>, and you just chose <b>${esc(after)}</b>. Nothing changed.</p><p>Switching starts reading the new account from scratch. Items already collected from the old account stay in your brief until you close them.</p><p><a href="/auth/google/start?mode=connect&amp;switch=${nonce}">Switch to the other account</a> · <a href="/settings?tab=connections">Keep ${esc(before)}</a></p></body>`,
    {
      status: 409,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": setCookie(FLOW_COOKIE, sealed, 600, "/auth"),
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}

export async function handleAuth(
  req: Request,
  env: Env,
  url: URL,
  publication: SourcePublication = sourcePublication(env),
): Promise<Response> {
  const jar = cookies(req);
  if (url.pathname === "/auth/google/start" && req.method === "GET") {
    const mode = url.searchParams.get("mode") === "connect" ? "connect" : "signin";
    let user: User | null = null;
    let scopes = SIGNIN_SCOPES;
    if (mode === "connect") {
      user = await userBySession(env, jar.get(SESSION_COOKIE) ?? "");
      if (!user) return redirect("/auth/google/start?mode=signin");
      const { settings } = await loadSettings(workspace(env, user));
      const wanted = googleScopes(settings);
      if (!wanted.length)
        return page(
          "No Google source is turned on",
          "Turn on Gmail, Calendar, Chat or Meeting notes in Settings → Sources and save, then connect Google. Only their scopes are requested.",
        );
      scopes = ["openid", "email", ...wanted];
    }
    const flow: Flow = {
      state: secret("st", 24),
      verifier: secret("pv", 48),
      mode,
      uid: user?.id ?? "",
      at: Date.now(),
    };
    const nonce = url.searchParams.get("switch");
    if (user && nonce) {
      try {
        const confirmation = JSON.parse(
          await open(env.APP_KEY, `google-switch:${nonce}`, jar.get(FLOW_COOKIE) ?? ""),
        ) as SwitchConfirmation;
        if (!validFor(confirmation, user)) return page("Sign-in expired", "Start the sign-in again from the website.");
        flow.confirmation = confirmation;
      } catch {
        return page("Sign-in expired", "Start the sign-in again from the website.");
      }
    }
    const sealed = await seal(env.APP_KEY, "oauth-flow", JSON.stringify(flow));
    const target = authUrl(env, req, {
      scopes,
      state: flow.state,
      challenge: await pkceChallenge(flow.verifier),
      offline: mode === "connect",
    });
    return redirect(target, [{ "Set-Cookie": setCookie(FLOW_COOKIE, sealed, 600, "/auth") }]);
  }

  if (url.pathname === "/auth/google/callback" && req.method === "GET") {
    const clear = { "Set-Cookie": setCookie(FLOW_COOKIE, "", 0, "/auth") };
    if (url.searchParams.get("error"))
      return page("Google sign-in was cancelled", "Nothing changed. You can try again.");
    let flow: Flow;
    try {
      flow = JSON.parse(await open(env.APP_KEY, "oauth-flow", jar.get(FLOW_COOKIE) ?? "")) as Flow;
    } catch {
      return page("Sign-in expired", "Start the sign-in again from the website.");
    }
    if (flow.state !== url.searchParams.get("state") || Date.now() - flow.at > 600_000)
      return page("Sign-in expired", "Start the sign-in again from the website.");
    const code = url.searchParams.get("code") ?? "";
    const { who, refresh, scopes, access } = await exchange(env, req, code, flow.verifier);
    if (!who.verified) return page("Email not verified", "Google says this account's email is not verified.", 403);

    if (flow.mode === "connect") {
      const user = await userBySession(env, jar.get(SESSION_COOKIE) ?? "");
      if (!user || user.id !== flow.uid) return page("Signed out", "Sign in again, then connect Google.");
      if (!refresh)
        return page(
          "Google did not grant offline access",
          "Remove Work briefing from your Google account's third-party access, then connect again.",
        );
      const ws = workspace(env, user);
      const current = await connection(ws);
      const switching = Boolean(current.email) && current.email !== who.email;
      const confirmed = flow.confirmation;
      if (switching || confirmed) {
        if (
          !confirmed ||
          !validFor(confirmed, user) ||
          confirmed.before !== current.email ||
          confirmed.generation !== current.generation ||
          confirmed.email !== who.email ||
          confirmed.sub !== who.sub
        )
          return switching
            ? switchPage(env, user, current, who)
            : page("Sign-in expired", "Start the sign-in again from the website.");
      }
      try {
        await saveConnection(env, ws, user, refresh, scopes, who.email, switching, current, access, publication);
      } catch (err) {
        if (!(err instanceof DbError && err.guard)) throw err;
        const latest = await connection(ws);
        return latest.email && latest.email !== who.email
          ? switchPage(env, user, latest, who)
          : page("Sign-in expired", "Start the sign-in again from the website.");
      }
      return redirect(`/settings?tab=connections&connected=1${switching ? "&switched=1" : ""}`, [clear]);
    }

    const db = control(env);
    let row = await db.one("SELECT * FROM users WHERE google_sub = ?", [who.sub]);
    if (!row) {
      row = await db.one("SELECT * FROM users WHERE email = ? AND google_sub IS NULL", [who.email]);
      if (row)
        await db.run("UPDATE users SET google_sub = ?, name = CASE WHEN name = '' THEN ? ELSE name END WHERE id = ?", [
          who.sub,
          who.name,
          row.id ?? "",
        ]);
    }
    let user = row ? toUser(row) : null;
    if (!user) {
      if (!allowed(env, who.email))
        return page("Not invited", "This demo is open to invited accounts only. Ask the owner to add your email.", 403);
      user = await provision(env, who.email, who.name, who.sub);
    }
    const token = await createSession(env, user.id);
    return redirect("/", [clear, { "Set-Cookie": setCookie(SESSION_COOKIE, token, SESSION_DAYS * 86_400) }]);
  }

  if (url.pathname === "/auth/logout" && req.method === "POST") {
    if (req.headers.get("X-Requested-With") !== "briefing") throw new HttpError(403, "csrf", "Missing request header.");
    await endSession(env, jar.get(SESSION_COOKIE) ?? "");
    return new Response(null, { status: 204, headers: { "Set-Cookie": setCookie(SESSION_COOKIE, "", 0) } });
  }
  throw new HttpError(404, "not_found", "Not found.");
}
