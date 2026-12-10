// The Worker: website assets, /api, /auth, /mcp, and the 1-minute schedule.
import { handleApi } from "./api.ts";
import { handleAuth } from "./auth.ts";
import { errorResponse } from "./http.ts";
import { handleMcp } from "./mcp.ts";
import { tickNotifications } from "./notify.ts";
import { scheduled } from "./runs.ts";

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
};

function secure(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
}

export default {
  async fetch(req, env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/api/")) return secure(await handleApi(req, env, url));
      if (url.pathname.startsWith("/auth/")) return secure(await handleAuth(req, env, url));
      if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) return secure(await handleMcp(req, env));
      return env.ASSETS.fetch(req);
    } catch (err) {
      return secure(errorResponse(err));
    }
  },

  async scheduled(event, env, ctx): Promise<void> {
    const minute = new Date(event.scheduledTime || Date.now()).getUTCMinutes();
    ctx.waitUntil(
      (async () => {
        await tickNotifications(env, event.scheduledTime || Date.now());
        if (minute % 15 === 0) await scheduled(env);
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
