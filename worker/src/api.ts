// /api/*: the website's API. The user always comes from the session, a bot key or a job key.
import { agendaNotes } from "./agenda_notes.ts";
import { handleJobAiRoutes } from "./ai_job_routes.ts";
import { HOSTED_JOB, handleHostedJob, handleHostedOwner, hostedOwnerPath } from "./ai_run_api.ts";
import { controlHostedRecovery, type HostedRuntime } from "./ai_runtime.ts";
import { handleAiSettings } from "./ai_settings_api.ts";
import { type SourcePublication, sourcePublication } from "./ai_source_publication.ts";
import { SESSION_COOKIE } from "./auth.ts";
import { getContext, searchMeetings } from "./context.ts";
import { num, str } from "./db.ts";
import { accessToken, connection, disconnect, options } from "./google.ts";
import { bearer, body, cookies, HttpError, json } from "./http.ts";
import { getMeetingContext } from "./meeting_context.ts";
import { handleMoneyApi } from "./money_api.ts";
import { currencyError } from "./money_currency.ts";
import { addPersonalNote, deletePersonalNote, editPersonalNote, listPersonalNotes } from "./personal_notes.ts";
import { addReminder, completeReminder, deleteReminder, listReminders, snoozeReminder } from "./reminders.ts";
import { cancelRun, connectRunner, getRun, latestRuns, removeRunner, requestRun, runner } from "./runs.ts";
import { DEFAULTS, SettingsError, validate } from "./settings.ts";
import {
  addTask,
  brief,
  bulkReschedule,
  detail,
  dismissNote,
  editTask,
  loadSettings,
  reopenNote,
  search,
  setStatus,
} from "./tasks.ts";
import {
  createTelegramLinkToken,
  disconnectTelegram,
  getTelegramConnection,
  handleTelegramWebhook,
  sendTestTelegram,
} from "./telegram.ts";
import {
  control,
  disableBotKey,
  mintDatabaseToken,
  now,
  rotateKey,
  type User,
  userByKey,
  userBySession,
  workspace,
} from "./users.ts";

const TASK = /^\/api\/tasks\/([TFLW]-\d{1,6})(?:\/(complete|drop|reopen))?$/;
const RUN = /^\/api\/runs\/([0-9a-f-]{36})$/;
const RUN_CANCEL = /^\/api\/runs\/([0-9a-f-]{36})\/cancel$/;
const NOTE = /^\/api\/notes\/([FLWI]-\d{1,6})\/(dismiss|reopen)$/;
const PERSONAL_NOTE = /^\/api\/personal-notes\/(P-\d{1,6})$/;
const REMINDER = /^\/api\/reminders\/(R-\d{1,6})(?:\/(snooze|complete))?$/;

async function sessionUser(req: Request, env: Env): Promise<User> {
  const user = await userBySession(env, cookies(req).get(SESSION_COOKIE) ?? "");
  if (!user) throw new HttpError(401, "signed_out", "Sign in to continue.");
  // Cross-site pages cannot set this header without a CORS preflight, which is never allowed.
  if (req.method !== "GET" && req.headers.get("X-Requested-With") !== "briefing")
    throw new HttpError(403, "csrf", "Missing request header.");
  // A tab opened for one account must not read or write another after a sign-in elsewhere.
  const expected = req.headers.get("X-Briefing-Account");
  if (expected && expected.toLowerCase() !== user.email)
    throw new HttpError(409, "account_changed", "You signed in as another account in another tab. Reload the page.");
  return user;
}

export async function me(env: Env, user: User) {
  const ws = workspace(env, user);
  const [google, run, settings, runs] = await Promise.all([
    connection(ws),
    runner(env, user),
    loadSettings(ws),
    latestRuns(ws, 1),
  ]);
  return {
    user: { email: user.email, name: user.name },
    keys: {
      job_key_at: user.job_key_at,
      bot_key_at: user.bot_key_at,
      db_token_at: user.db_token_at,
      db_token_expires: user.db_token_expires,
    },
    google: { status: google.status, email: google.email, scopes: google.scopes, connected_at: google.connected_at },
    runner: run,
    settings_saved: settings.version > 0,
    timezone: settings.settings.user.timezone,
    last_run: runs[0] ?? null,
    upstream: env.UPSTREAM_REPO,
    app_url: env.APP_URL,
    mcp_url: `${env.APP_URL}/mcp`,
  };
}

export async function handleApi(
  req: Request,
  env: Env,
  url: URL,
  ctx?: ExecutionContext,
  hosted: HostedRuntime | null = null,
  publication: SourcePublication = sourcePublication(env),
): Promise<Response> {
  const path = url.pathname;
  const method = req.method;

  // Never resolve browser or legacy job credentials on the isolated job namespace.
  const runtime = (env as Env & { AI_HOSTED_RUNTIME?: string }).AI_HOSTED_RUNTIME === "enabled" ? hosted : null;
  if (path.startsWith(HOSTED_JOB)) return handleHostedJob(req, runtime);
  if (path === "/api/health") return json({ ok: true, service: "work-briefing" });
  if (path === "/api/telegram/webhook") return handleTelegramWebhook(req, env, ctx);

  if (path === "/api/job/google-token" && method === "POST") {
    const user = await userByKey(env, "job", bearer(req));
    if (!user) throw new HttpError(401, "bad_key", "Job key refused.");
    return json(await accessToken(env, workspace(env, user), user));
  }
  if (path === "/api/job/ai-routes" && method === "POST") {
    const user = await userByKey(env, "job", bearer(req));
    if (!user) throw new HttpError(401, "bad_key", "Job key refused.");
    return handleJobAiRoutes(req, env, user);
  }

  const user = await sessionUser(req, env);
  if (path === "/api/ai/transcripts/verify") return publication.verify(req, user, workspace(env, user));
  if (hostedOwnerPath(path)) {
    const ws = workspace(env, user);
    return handleHostedOwner(req, user, ws, runtime, controlHostedRecovery(control(env)), () =>
      publication.canVerify(ws, user),
    );
  }
  if (path.startsWith("/api/ai/")) return handleAiSettings(req, env, user.id, path);
  const ws = workspace(env, user);

  if (path === "/api/me" && method === "GET") return json(await me(env, user));

  if (path === "/api/brief" && method === "GET") {
    const { settings } = await loadSettings(ws);
    return json(await brief(ws, settings));
  }

  if (path === "/api/tasks" && method === "GET") {
    const { settings } = await loadSettings(ws);
    const status = url.searchParams.get("status");
    const scopeParam = url.searchParams.get("scope");
    return json(
      await search(ws, settings, {
        q: url.searchParams.get("q") ?? "",
        status: status === "closed" || status === "all" ? status : "active",
        scope: scopeParam === "work" || scopeParam === "personal" ? scopeParam : undefined,
        priority: url.searchParams.get("priority") ?? undefined,
        project: url.searchParams.get("project") ?? undefined,
        since: url.searchParams.get("since") ?? undefined,
        until: url.searchParams.get("until") ?? undefined,
        cursor: url.searchParams.get("cursor") ?? undefined,
        limit: Number(url.searchParams.get("limit")) || 200,
      }),
    );
  }
  if (path === "/api/tasks" && method === "POST") {
    return json({ task: await addTask(ws, await body(req), "web") }, 201);
  }
  if (path === "/api/tasks/reschedule" && method === "POST") {
    const { settings } = await loadSettings(ws);
    return json(await bulkReschedule(ws, settings, await body(req), "web"));
  }
  const t = TASK.exec(path);
  if (t?.[1]) {
    const id = t[1];
    if (!t[2] && method === "GET") {
      const { settings } = await loadSettings(ws);
      return json(await detail(ws, settings, id));
    }
    if (!t[2] && method === "PATCH") return json({ task: await editTask(ws, id, await body(req), "web") });
    if (t[2] && method === "POST") {
      const b = await body<{ revision?: unknown; outcome?: unknown }>(req);
      const { settings } = await loadSettings(ws);
      const action = t[2] as "complete" | "drop" | "reopen";
      return json({ task: await setStatus(ws, id, b.revision, action, "web", b.outcome, settings.user.timezone) });
    }
  }

  const n = NOTE.exec(path);
  if (n?.[1] && method === "POST") {
    if (n[2] === "reopen") await reopenNote(ws, n[1], "web");
    else await dismissNote(ws, n[1], "web");
    return json({ ok: true });
  }

  if (path === "/api/personal-notes" && method === "GET") {
    return json({
      notes: await listPersonalNotes(ws, {
        q: url.searchParams.get("q") ?? "",
        pinnedOnly: url.searchParams.get("pinned") === "1",
      }),
    });
  }
  if (path === "/api/personal-notes" && method === "POST") {
    return json({ note: await addPersonalNote(ws, await body(req)) }, 201);
  }
  const pn = PERSONAL_NOTE.exec(path);
  if (pn?.[1]) {
    if (method === "PATCH") return json({ note: await editPersonalNote(ws, pn[1], await body(req)) });
    if (method === "DELETE") {
      await deletePersonalNote(ws, pn[1]);
      return json({ ok: true });
    }
  }

  if (path === "/api/agenda-notes" && method === "GET") {
    const event = url.searchParams.get("event");
    if (!event) throw new HttpError(400, "bad_request", "Select a calendar event.");
    return json({ notes: await agendaNotes(ws, event) });
  }
  if (path === "/api/meeting-context" && method === "GET") {
    const event = url.searchParams.get("event");
    if (!event) throw new HttpError(400, "bad_request", "Select a calendar event.");
    const { settings } = await loadSettings(ws);
    return json(await getMeetingContext(ws, settings, event));
  }
  if (path === "/api/context" && method === "GET") {
    const { settings } = await loadSettings(ws);
    return json(
      await getContext(ws, settings, {
        query: url.searchParams.get("q") ?? "",
        includeClosed: url.searchParams.get("include_closed") !== "0",
        includeNotes: true,
      }),
    );
  }
  if (path === "/api/meetings" && method === "GET") {
    const { settings } = await loadSettings(ws);
    return json({
      meetings: await searchMeetings(ws, {
        q: url.searchParams.get("q") ?? "",
        since: url.searchParams.get("since") ?? "",
        limit: Number(url.searchParams.get("limit")) || 15,
        settings,
      }),
    });
  }

  if (path === "/api/reminders" && method === "GET") {
    return json({
      reminders: await listReminders(ws, { includeDone: url.searchParams.get("include_done") === "1" }),
    });
  }
  if (path === "/api/reminders" && method === "POST") {
    const { settings } = await loadSettings(ws);
    return json({ reminder: await addReminder(ws, settings.user.timezone, await body(req)) }, 201);
  }
  const rem = REMINDER.exec(path);
  if (rem?.[1]) {
    const rid = rem[1];
    if (!rem[2] && method === "DELETE") {
      await deleteReminder(ws, rid);
      return json({ ok: true });
    }
    if (rem[2] === "complete" && method === "POST") {
      const { settings } = await loadSettings(ws);
      const { reminder } = await completeReminder(ws, rid, settings.user.timezone);
      return json({ reminder });
    }
    if (rem[2] === "snooze" && method === "POST") {
      const { settings } = await loadSettings(ws);
      const b = await body<{ minutes?: unknown; remind_at?: unknown }>(req);
      return json({ reminder: await snoozeReminder(ws, rid, settings.user.timezone, b) });
    }
  }

  if (path.startsWith("/api/money/")) {
    return handleMoneyApi(req, ws, url);
  }

  if (path === "/api/telegram" && method === "GET") {
    return json({ telegram: await getTelegramConnection(env, user.id) });
  }
  if (path === "/api/telegram/link-token" && method === "POST") {
    return json(await createTelegramLinkToken(env, user));
  }
  if (path === "/api/telegram" && method === "DELETE") {
    await disconnectTelegram(env, ws, user.id);
    return json({ ok: true });
  }
  if (path === "/api/telegram/test" && method === "POST") {
    await sendTestTelegram(env, user.id);
    return json({ ok: true });
  }

  if (path === "/api/settings" && method === "GET") {
    const s = await loadSettings(ws);
    return json({
      settings: s.settings,
      version: s.version,
      updated_at: s.updated_at,
      defaults: DEFAULTS,
      invalid: s.invalid ?? null,
    });
  }
  if (path === "/api/settings" && method === "PUT") {
    const b = await body<{ settings?: unknown; version?: unknown }>(req);
    let clean: ReturnType<typeof validate>;
    try {
      clean = validate(b.settings);
    } catch (err) {
      if (err instanceof SettingsError) throw new HttpError(422, "invalid", err.message);
      throw err;
    }
    const version = typeof b.version === "number" ? b.version : -1;
    const at = now();
    const saved = await publication.save(ws, user, clean, async (normalized) => {
      const res = await ws
        .all(
          `INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET version = version + 1, data_json = excluded.data_json, updated_at = excluded.updated_at
       WHERE settings.version = ?
       RETURNING version, money_unit`,
          [normalized, at, version],
        )
        .catch(currencyError);
      if (!res.length) {
        const s = await loadSettings(ws);
        throw new HttpError(409, "conflict", "Settings changed in another tab. Here are the saved values.", {
          settings: s.settings,
          version: s.version,
        });
      }
      return num(res[0]?.version);
    });
    return json({ settings: clean, version: saved, updated_at: at });
  }

  if (path === "/api/options" && method === "GET") {
    const rows = await ws.all("SELECT kind, value, label, found_at FROM discovered_options ORDER BY kind, value");
    const out: Record<string, { value: string; label: string; found_at: string }[]> = {};
    for (const r of rows) {
      const list = out[str(r.kind)] ?? [];
      list.push({ value: str(r.value), label: str(r.label), found_at: str(r.found_at) });
      out[str(r.kind)] = list;
    }
    return json({ options: out });
  }

  if (path === "/api/google/options" && method === "GET") {
    return json({
      options: await options(env, ws, user, url.searchParams.get("kind") ?? "", url.searchParams.get("q") ?? ""),
    });
  }
  if (path === "/api/google/disconnect" && method === "POST") {
    await disconnect(env, ws, user);
    return json({ ok: true });
  }

  if (path === "/api/runner" && method === "GET") return json({ runner: await runner(env, user) });
  if (path === "/api/runner" && method === "PUT") {
    const b = await body<{ repo?: unknown; token?: unknown }>(req);
    return json({ runner: await connectRunner(env, user, String(b.repo ?? "").trim(), String(b.token ?? "").trim()) });
  }
  if (path === "/api/runner" && method === "DELETE") {
    await removeRunner(env, user);
    return json({ ok: true });
  }

  if (path === "/api/keys/job" && method === "POST") return json({ key: await rotateKey(env, user, "job") });
  if (path === "/api/keys/bot" && method === "POST") return json({ key: await rotateKey(env, user, "bot") });
  if (path === "/api/keys/bot" && method === "DELETE") {
    await disableBotKey(env, user);
    return json({ ok: true });
  }
  if (path === "/api/keys/database" && method === "POST") {
    const b = await body<{ revoke_others?: unknown }>(req);
    const { token, expires } = await mintDatabaseToken(env, user, b.revoke_others === true);
    return json({ url: user.db_url.replace(/^https:\/\//, "libsql://"), token, expires });
  }

  if (path === "/api/runs" && method === "GET") return json({ runs: await latestRuns(ws, 10) });
  if ((path === "/api/runs" || path === "/api/runs/sync-only") && method === "POST") {
    // Old Workers ignored unknown request fields. Use a new route (old Worker: 404), never a legacy retry.
    const b = await body<{ debug?: unknown; backfill_days?: unknown }>(req);
    if (Object.keys(b).some((key) => key !== "debug" && key !== "backfill_days"))
      throw new HttpError(
        422,
        "invalid",
        "Unexpected refresh option. Use the Sync only endpoint for a source-only run.",
      );
    const days = b.backfill_days ?? 0;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > 90)
      throw new HttpError(422, "invalid", "backfill_days must be a whole number from 0 to 90.");
    const { run, created } = await requestRun(
      env,
      user,
      "web",
      b.debug === true,
      days,
      undefined,
      path === "/api/runs/sync-only" ? "sources_only" : "legacy",
    );
    return json({ run, created }, 202);
  }
  const r = RUN.exec(path);
  if (r?.[1] && method === "GET") return json({ run: await getRun(ws, r[1]) });
  const c = RUN_CANCEL.exec(path);
  if (c?.[1] && method === "POST") return json({ run: await cancelRun(env, user, c[1]) });

  throw new HttpError(404, "not_found", "Not found.");
}

export { DEFAULTS };
