// /auth/*: Google sign-in and the Google source connection, then sessions.
import { open, pkceChallenge, seal, secret } from "./crypto.ts";
import { authUrl, exchange, SIGNIN_SCOPES, saveConnection } from "./google.ts";
import { cookies, HttpError, redirect, setCookie } from "./http.ts";
import { GOOGLE_SCOPES, googleScopes } from "./settings.ts";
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

type Flow = { state: string; verifier: string; mode: "signin" | "connect"; uid: string; at: number };

function page(title: string, text: string, status = 400): Response {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5"><h1>${esc(title)}</h1><p>${esc(text)}</p><p><a href="/">Back to Work briefing</a></p></body>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

export async function handleAuth(req: Request, env: Env, url: URL): Promise<Response> {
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
      scopes = ["openid", "email", ...(wanted.length ? wanted : Object.values(GOOGLE_SCOPES).flat())];
    }
    const flow: Flow = {
      state: secret("st", 24),
      verifier: secret("pv", 48),
      mode,
      uid: user?.id ?? "",
      at: Date.now(),
    };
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
    const { who, refresh, scopes } = await exchange(env, req, code, flow.verifier);
    if (!who.verified) return page("Email not verified", "Google says this account's email is not verified.", 403);

    if (flow.mode === "connect") {
      const user = await userBySession(env, jar.get(SESSION_COOKIE) ?? "");
      if (!user || user.id !== flow.uid) return page("Signed out", "Sign in again, then connect Google.");
      if (!refresh)
        return page(
          "Google did not grant offline access",
          "Remove Work briefing from your Google account's third-party access, then connect again.",
        );
      await saveConnection(env, workspace(env, user), user, refresh, scopes, who.email);
      return redirect("/settings?tab=google&connected=1", [clear]);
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
