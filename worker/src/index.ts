// The Worker: website assets, /api, /auth, /mcp, and the unified 1-minute schedule.
import { handleApi } from "./api.ts";
import { handleAuth } from "./auth.ts";
import { syncCalendarLive, type TokenCache } from "./calendar_sync.ts";
import { str } from "./db.ts";
import { errorResponse } from "./http.ts";
import { handleMcp } from "./mcp.ts";
import { tickNotificationsForUser } from "./notify.ts";
import { scheduled } from "./runs.ts";
import type { Settings } from "./settings.ts";
import { loadSettings } from "./tasks.ts";
import { control, toUser, type User, workspace } from "./users.ts";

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
    const at = event.scheduledTime || Date.now();
    const minute = new Date(at).getUTCMinutes();
    // Stagger 5-min calendar sync to :02, :07, :12, ... so it never collides with :00/:15/:30/:45 refresh & digest peaks.
    const runCalSync = minute % 5 === 2;
    const runRefreshSchedule = minute % 15 === 0;
    const pruneLog = minute === 7;
    const tgEnabled = Boolean(env.TELEGRAM_BOT_TOKEN?.trim());

    ctx.waitUntil(
      (async () => {
        // Fetch users, linked Telegram chats, and runner owners in ONE control-DB subrequest.
        let users: User[] = [];
        const chatByUser = new Map<string, string>();
        const runnerUserIds = new Set<string>();
        try {
          const [userRows = [], linkRows = [], runnerRows = []] = await control(env).many([
            { sql: "SELECT * FROM users" },
            { sql: "SELECT user_id, chat_id FROM telegram_links" },
            { sql: "SELECT user_id FROM runners" },
          ]);
          users = userRows.map(toUser);
          for (const r of linkRows) chatByUser.set(str(r.user_id), str(r.chat_id));
          for (const r of runnerRows) runnerUserIds.add(str(r.user_id));
        } catch (err) {
          console.error("cron control load failed", err instanceof Error ? err.message : "unknown");
          return;
        }

        const settingsCache = new Map<string, { settings: Settings; version: number }>();

        for (const user of users) {
          const chatId = chatByUser.get(user.id) ?? "";
          const needNotify = tgEnabled && Boolean(chatId);
          if (!runCalSync && !needNotify) continue;

          const ws = workspace(env, user);
          let loaded: { settings: Settings; version: number };
          try {
            loaded = await loadSettings(ws);
            settingsCache.set(user.id, { settings: loaded.settings, version: loaded.version });
          } catch (err) {
            console.error("cron settings load failed", err instanceof Error ? err.message : "unknown");
            continue;
          }

          // Share one Google access token per user between calendar sync and meeting pre-alert verification.
          const tokenCache: TokenCache = {};
          if (runCalSync) {
            try {
              await syncCalendarLive(env, ws, user, loaded.settings, chatId, tokenCache, at);
            } catch (err) {
              console.error("calendar sync failed for a user", err instanceof Error ? err.message : "unknown");
            }
          }
          if (needNotify) {
            try {
              await tickNotificationsForUser(env, ws, user, chatId, loaded.settings, tokenCache, at, pruneLog);
            } catch (err) {
              console.error("notification tick failed for a user", err instanceof Error ? err.message : "unknown");
            }
          }
        }

        if (runRefreshSchedule) {
          try {
            await scheduled(env, users, settingsCache, runnerUserIds);
          } catch (err) {
            console.error("scheduled refresh tick failed", err instanceof Error ? err.message : "unknown");
          }
        }
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
