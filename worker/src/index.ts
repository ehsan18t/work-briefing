// The Worker: website assets, /api, /auth, /mcp, and the unified 1-minute schedule.
import { handleApi } from "./api.ts";
import { handleAuth } from "./auth.ts";
import { budgetLeft, type SubrequestBudget, spendBudget, syncCalendarLive, type TokenCache } from "./calendar_sync.ts";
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
  async fetch(req, env, ctx): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/api/")) return secure(await handleApi(req, env, url, ctx));
      if (url.pathname.startsWith("/auth/")) return secure(await handleAuth(req, env, url));
      if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) return secure(await handleMcp(req, env));
      return secure(await env.ASSETS.fetch(req));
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
        // Keep safely under Cloudflare Workers Free-tier 50 outbound fetch() subrequest cap per cron tick.
        const budget: SubrequestBudget = { used: 0, limit: 42 };
        // Fetch users, linked Telegram chats, and runner owners in ONE control-DB subrequest.
        let users: User[] = [];
        const chatByUser = new Map<string, string>();
        const runnerUserIds = new Set<string>();
        try {
          spendBudget(budget, 1);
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
        const tokenCaches = new Map<string, TokenCache>();

        // Pass 1 (highest priority): exact-minute reminders, meeting alerts (with live verify), and digests.
        for (const user of users) {
          const chatId = chatByUser.get(user.id) ?? "";
          const needNotify = tgEnabled && Boolean(chatId);
          if (!needNotify) continue;
          if (budgetLeft(budget) < 3) break;

          const ws = workspace(env, user);
          let loaded: { settings: Settings; version: number };
          try {
            spendBudget(budget, 1);
            loaded = await loadSettings(ws);
            settingsCache.set(user.id, { settings: loaded.settings, version: loaded.version });
          } catch (err) {
            console.error("cron settings load failed", err instanceof Error ? err.message : "unknown");
            continue;
          }

          const tokenCache: TokenCache = {};
          tokenCaches.set(user.id, tokenCache);
          try {
            await tickNotificationsForUser(env, ws, user, chatId, loaded.settings, tokenCache, at, pruneLog, budget);
          } catch (err) {
            console.error("notification tick failed for a user", err instanceof Error ? err.message : "unknown");
          }
        }

        // Pass 2 (:02/:07/...): live 5-min Google Calendar sync, bounded by remaining subrequest budget.
        if (runCalSync) {
          for (const user of users) {
            if (budgetLeft(budget) < 6) break;
            const chatId = chatByUser.get(user.id) ?? "";
            const ws = workspace(env, user);
            let loaded = settingsCache.get(user.id);
            if (!loaded) {
              try {
                spendBudget(budget, 1);
                const fresh = await loadSettings(ws);
                loaded = { settings: fresh.settings, version: fresh.version };
                settingsCache.set(user.id, loaded);
              } catch (err) {
                console.error("cron settings load failed", err instanceof Error ? err.message : "unknown");
                continue;
              }
            }
            const tokenCache = tokenCaches.get(user.id) ?? {};
            try {
              await syncCalendarLive(env, ws, user, loaded.settings, chatId, tokenCache, at, budget);
            } catch (err) {
              console.error("calendar sync failed for a user", err instanceof Error ? err.message : "unknown");
            }
          }
        }

        if (runRefreshSchedule) {
          try {
            await scheduled(env, users, settingsCache, runnerUserIds, budget);
          } catch (err) {
            console.error("scheduled refresh tick failed", err instanceof Error ? err.message : "unknown");
          }
        }
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
