// Telegram Bot API client, verified private-chat linking, webhook handler, inline callbacks,
// and preset-routed text/voice/photo AI capture.

import { parseChecklist } from "../../shared/checklist.ts";
import type { Settings, TelegramConnection } from "../../shared/types.ts";
import { type BrokeredAiRoute, resolveJobAiRoutes } from "./ai_job_routes.ts";
import { buildProviderRequest, parseProviderReply } from "./ai_providers.ts";
import { getContext } from "./context.ts";
import { same, secret, sha256 } from "./crypto.ts";
import { type Db, DbError, str } from "./db.ts";
import { HttpError, json } from "./http.ts";
import { CAPTURE_TTL_MS, captureKey, readCapture, saveCapture } from "./money_capture.ts";
import {
  deliverMoneyCapture,
  executeMoneyIntent,
  formatBillsHtml,
  formatMoneySummaryHtml,
  handleMoneyCallback,
  MONEY_ACTIONS,
  MONEY_TELEGRAM_PROMPT_RULES,
  quickSpendItem,
} from "./money_telegram.ts";
import { addPersonalNote, editPersonalNote, listPersonalNotes } from "./personal_notes.ts";
import { dueDay } from "./ranking.ts";
import {
  addCalendarDays,
  addReminder,
  completeReminder,
  formatLocalTime,
  listReminders,
  localDateTimeToUtcIso,
  localParts,
  snoozeSentReminder,
  updateNotificationSettings,
} from "./reminders.ts";
import { addTask, brief, bulkReschedule, editTask, loadSettings, search, setStatus } from "./tasks.ts";
import { control, now, toUser, type User, workspace } from "./users.ts";

const TG_API = "https://api.telegram.org";
const AI_ARM_KEY = "tg:ai_armed";
const SMART_ARM_KEY = "tg:smart_armed";
const AI_ARM_TTL_MS = 5 * 60_000;
const LINK_TOKEN_TTL_MS = 15 * 60_000;
const MAX_VOICE_BYTES = 2 * 1024 * 1024; // 2 MB keeps base64 encoding well under Workers 10 ms CPU limit

export type InlineButton = { text: string; callback_data?: string; url?: string };

let cachedBotUsername: string | null = null;

export function escHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\/\S+$/i.test(url.trim());
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Truncates Telegram HTML safely on line boundaries so tags are never split mid-tag. */
export function safeTruncateHtml(html: string, maxLen = 3900): string {
  if (html.length <= maxLen) return html;
  const lines = html.split("\n");
  const out: string[] = [];
  let len = 0;
  for (const line of lines) {
    const add = (out.length ? 1 : 0) + line.length;
    if (len + add > maxLen - 20) break;
    out.push(line);
    len += add;
  }
  if (!out.length) {
    // Strip tags, unescape entities, escape once, then slice to maxLen and trim any cut entity.
    const plain = unescapeHtml(html.replace(/<[^>]*>/g, ""));
    const escaped = escHtml(plain)
      .slice(0, Math.max(0, maxLen - 4))
      .replace(/&[a-z#0-9]*$/i, "");
    return `${escaped}\n...`;
  }
  return `${out.join("\n")}\n...`;
}

async function tgCall(env: Env, method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) throw new HttpError(503, "telegram_not_configured", "TELEGRAM_BOT_TOKEN is not set on the Worker.");
  const res = await fetch(`${TG_API}/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || data.ok === false) {
    throw new HttpError(502, "telegram_error", String(data.description ?? `Telegram HTTP ${res.status}`), {
      telegram_status: res.status,
      ...(res.ok && Number.isInteger(data.error_code) ? { telegram_error_code: data.error_code } : {}),
    });
  }
  return data;
}

async function botUsername(env: Env): Promise<string> {
  if (cachedBotUsername) return cachedBotUsername;
  if (!env.TELEGRAM_BOT_TOKEN?.trim()) return "";
  try {
    const data = await tgCall(env, "getMe", {});
    const result = data.result as Record<string, unknown> | undefined;
    const uname = String(result?.username ?? "").trim();
    if (uname) cachedBotUsername = uname;
    return uname;
  } catch {
    return "";
  }
}

export async function sendTelegram(env: Env, chatId: string, html: string, buttons?: InlineButton[][]): Promise<void> {
  const safeButtons = buttons
    ?.map((row) =>
      row.filter((b) => {
        if (b.url !== undefined) return isSafeHttpUrl(b.url);
        return Boolean(b.callback_data);
      }),
    )
    .filter((row) => row.length > 0);
  const text = safeTruncateHtml(html, 3900);
  const replyMarkup = safeButtons?.length ? { reply_markup: { inline_keyboard: safeButtons } } : {};
  try {
    await tgCall(env, "sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...replyMarkup,
    });
  } catch (err) {
    // Fallback to plain text if Telegram rejects malformed HTML entities.
    if (err instanceof HttpError && /can't parse entities|parse_mode/i.test(err.message)) {
      const plain = unescapeHtml(text.replace(/<[^>]*>/g, "")).slice(0, 3900);
      await tgCall(env, "sendMessage", {
        chat_id: chatId,
        text: plain,
        disable_web_page_preview: true,
        ...replyMarkup,
      });
      return;
    }
    throw err;
  }
}

export async function getTelegramConnection(env: Env, userId: string): Promise<TelegramConnection> {
  // Control DB telegram_links is the single source of truth used by both cron and webhooks.
  const row = await control(env).one(
    "SELECT chat_id, username, first_name, linked_at FROM telegram_links WHERE user_id = ?",
    [userId],
  );
  return {
    connected: Boolean(row),
    chat_id: row ? str(row.chat_id) : "",
    username: row ? str(row.username) : "",
    first_name: row ? str(row.first_name) : "",
    linked_at: row ? str(row.linked_at) : "",
    bot_configured: Boolean(env.TELEGRAM_BOT_TOKEN?.trim()),
  };
}

/** Creates a short-lived one-time verification token so only the owner of the Telegram chat can bind their account. */
export async function createTelegramLinkToken(
  env: Env,
  user: User,
): Promise<{ token: string; command: string; deep_link: string; expires_at: string }> {
  if (!env.TELEGRAM_BOT_TOKEN?.trim()) {
    throw new HttpError(503, "telegram_not_configured", "TELEGRAM_BOT_TOKEN is not set on the Worker.");
  }
  const token = secret("wbtg", 18);
  const hash = await sha256(token);
  const at = now();
  const expiresAt = new Date(Date.now() + LINK_TOKEN_TTL_MS).toISOString();
  const ctl = control(env);
  await ctl.many([
    { sql: "DELETE FROM telegram_link_tokens WHERE expires_at <= ? OR user_id = ?", args: [at, user.id] },
    {
      sql: "INSERT INTO telegram_link_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
      args: [hash, user.id, expiresAt],
    },
  ]);
  const uname = await botUsername(env);
  return {
    token,
    command: `/start ${token}`,
    deep_link: uname ? `https://t.me/${uname}?start=${encodeURIComponent(token)}` : "",
    expires_at: expiresAt,
  };
}

async function consumeLinkToken(
  env: Env,
  token: string,
  chatId: string,
  telegramUserId: string,
  username: string,
  firstName: string,
  updateId: unknown,
  messageId: unknown,
): Promise<{ ok: true; user: User } | { ok: false; message: string }> {
  const hash = await sha256(token);
  const ctl = control(env);
  const at = now();
  // A prefixed receipt cannot be redeemed as a token. Reuse its expiry and revocation lifecycle.
  const receipt =
    typeof updateId === "number" &&
    Number.isSafeInteger(updateId) &&
    updateId >= 0 &&
    typeof messageId === "number" &&
    Number.isSafeInteger(messageId) &&
    messageId > 0
      ? `linked:${await sha256(JSON.stringify([hash, chatId, telegramUserId, updateId, messageId]))}`
      : null;
  let user: User;
  try {
    const [owners, linked] = await ctl.tx(
      [
        {
          sql: "SELECT * FROM users WHERE id = (SELECT user_id FROM telegram_link_tokens WHERE token_hash = ?)",
          args: [hash],
        },
        {
          sql: `INSERT INTO telegram_links (chat_id, user_id, telegram_user_id, username, first_name, linked_at)
                SELECT ?, user_id, ?, ?, ?, ? FROM telegram_link_tokens
                WHERE token_hash = ? AND EXISTS (SELECT 1 FROM users WHERE id = telegram_link_tokens.user_id)
                AND NOT EXISTS (
                  SELECT 1 FROM telegram_links WHERE chat_id = ? AND user_id <> telegram_link_tokens.user_id
                )
                ON CONFLICT(user_id) DO UPDATE SET chat_id = excluded.chat_id, telegram_user_id = excluded.telegram_user_id,
                  username = excluded.username, first_name = excluded.first_name, linked_at = excluded.linked_at
                RETURNING user_id`,
          args: [chatId, telegramUserId, username, firstName, at, hash, chatId],
        },
        {
          sql: "UPDATE telegram_link_tokens SET token_hash = ? WHERE token_hash = ? AND changes() = 1 AND ? IS NOT NULL",
          args: [receipt, hash, receipt],
        },
        // Occupied chats and deliveries without stable IDs still consume the one-time code.
        { sql: "DELETE FROM telegram_link_tokens WHERE token_hash = ?", args: [hash] },
      ],
      {
        sql: "EXISTS (SELECT 1 FROM telegram_link_tokens WHERE token_hash = ? AND julianday(expires_at) > julianday('now'))",
        args: [hash],
      },
    );
    if (!owners?.[0]) return { ok: false, message: "Account not found." };
    if (!linked?.length) {
      return {
        ok: false,
        message: "This Telegram chat is already linked to another Work Briefing account. Disconnect it there first.",
      };
    }
    user = toUser(owners[0]);
  } catch (err) {
    // A redelivery and a lost commit acknowledgment need the same proof; never re-bind on replay.
    if (receipt) {
      const owner = await ctl.one(
        `SELECT u.* FROM telegram_link_tokens t JOIN telegram_links l ON l.user_id = t.user_id
         JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? AND julianday(t.expires_at) > julianday('now')
         AND l.chat_id = ? AND l.telegram_user_id = ?`,
        [receipt, chatId, telegramUserId],
      );
      if (owner) return { ok: true, user: toUser(owner) };
    }
    if (!(err instanceof DbError && err.guard)) throw err;
    return {
      ok: false,
      message:
        "That link code is invalid or expired. Generate a fresh code in Work Briefing Settings -> Notifications.",
    };
  }
  const ws = workspace(env, user);
  await ws
    .run(
      `INSERT INTO telegram_connection (id, chat_id, username, first_name, linked_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET chat_id = excluded.chat_id, username = excluded.username,
         first_name = excluded.first_name, linked_at = excluded.linked_at`,
      [chatId, username, firstName, at],
    )
    .catch(() => undefined);
  return { ok: true, user };
}

export async function disconnectTelegram(env: Env, ws: Db, userId: string): Promise<void> {
  await control(env).tx([
    { sql: "DELETE FROM telegram_links WHERE user_id = ?", args: [userId] },
    { sql: "DELETE FROM telegram_link_tokens WHERE user_id = ?", args: [userId] },
  ]);
  await ws.run("DELETE FROM telegram_connection WHERE id = 1").catch(() => undefined);
}

export async function sendTestTelegram(env: Env, userId: string): Promise<void> {
  const conn = await getTelegramConnection(env, userId);
  if (!conn.connected) throw new HttpError(422, "not_connected", "Telegram is not linked yet.");
  await sendTelegram(
    env,
    conn.chat_id,
    "<b>Work Briefing connected.</b>\nMeeting alerts, reminders, and /ai capture are ready.",
  );
}

/** O(1) lookup of the user who owns this verified private Telegram chat. */
async function userForChat(env: Env, chatId: string, fromUserId: string): Promise<{ user: User; ws: Db } | null> {
  const row = await control(env).one(
    `SELECT u.*, l.telegram_user_id FROM telegram_links l
     JOIN users u ON u.id = l.user_id
     WHERE l.chat_id = ?`,
    [chatId],
  );
  if (!row) return null;
  const boundUid = str(row.telegram_user_id);
  if (boundUid && boundUid !== fromUserId) return null;
  const user = toUser(row);
  return { user, ws: workspace(env, user) };
}

function bytesToBase64(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof native === "function") return native.call(bytes);
  const parts: string[] = [];
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunk)));
  }
  return btoa(parts.join(""));
}

async function downloadTelegramMedia(
  env: Env,
  fileId: string,
  fallbackMime: string,
): Promise<{ base64: string; mimeType: string } | null> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return null;
  const info = await tgCall(env, "getFile", { file_id: fileId });
  const result = info.result as Record<string, unknown> | undefined;
  const filePath = String(result?.file_path ?? "");
  const fileSize = Number(result?.file_size ?? 0);
  if (!filePath || fileSize > MAX_VOICE_BYTES) return null;
  const res = await fetch(`${TG_API}/file/bot${token}/${filePath}`);
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  const contentLen = Number(res.headers.get("content-length") ?? 0);
  if (contentLen > MAX_VOICE_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  // Stream with strict byte cap so chunked responses without Content-Length cannot OOM the Worker
  let buf: Uint8Array;
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_VOICE_BYTES) {
            await reader.cancel().catch(() => undefined);
            return null;
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    buf = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      buf.set(c, offset);
      offset += c.byteLength;
    }
  } else {
    buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > MAX_VOICE_BYTES) return null;
  }
  const low = filePath.toLowerCase();
  const mimeType = low.endsWith(".mp3")
    ? "audio/mpeg"
    : low.endsWith(".m4a")
      ? "audio/mp4"
      : low.endsWith(".wav")
        ? "audio/wav"
        : low.endsWith(".png")
          ? "image/png"
          : low.endsWith(".webp")
            ? "image/webp"
            : low.endsWith(".jpg") || low.endsWith(".jpeg")
              ? "image/jpeg"
              : fallbackMime;
  return { base64: bytesToBase64(buf), mimeType };
}

export function pickTelegramPhotoFileId(photos: unknown): string | null {
  if (!Array.isArray(photos) || photos.length === 0) return null;
  const candidates = photos
    .filter(
      (p): p is Record<string, unknown> =>
        Boolean(p) && typeof p === "object" && typeof (p as Record<string, unknown>).file_id === "string",
    )
    .filter((p) => typeof p.file_size !== "number" || p.file_size <= MAX_VOICE_BYTES);
  if (!candidates.length) return null;
  // Sort by pixel area descending (works even when Telegram omits optional PhotoSize.file_size!).
  candidates.sort((a, b) => {
    const areaB = Number(b.width ?? 0) * Number(b.height ?? 0);
    const areaA = Number(a.width ?? 0) * Number(a.height ?? 0);
    if (areaB !== areaA) return areaB - areaA;
    return Number(b.file_size ?? 0) - Number(a.file_size ?? 0);
  });
  return String(candidates[0]?.file_id ?? "") || null;
}

type ParsedIntent = {
  action:
    | "add_task"
    | "add_reminder"
    | "update_list"
    | "complete_task"
    | "reschedule_today"
    | "get_brief"
    | "get_personal"
    | "get_reminders"
    | "get_context"
    | "search"
    | "update_notifications"
    | "chat"
    | string;
  [key: string]: unknown;
  title?: string;
  scope?: "work" | "personal";
  priority?: "urgent" | "high" | "medium" | "low" | "";
  due_date?: string | null;
  planned_date?: string | null;
  remind_at?: string;
  repeat_rule?: "daily" | "weekdays" | "weekly" | "monthly" | "";
  notes?: string;
  checklist_items?: string[];
  toggle_items?: { item: string; checked?: boolean }[];
  target_id?: string;
  query?: string;
  to_date?: string;
  max_priority?: "urgent" | "high" | "medium" | "low";
  notification_patch?: Record<string, unknown>;
  reply?: string;
};

function asStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function asStrArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
}

function asToggleArray(v: unknown): { item: string; checked?: boolean }[] {
  if (!Array.isArray(v)) return [];
  const out: { item: string; checked?: boolean }[] = [];
  for (const x of v) {
    if (!x || typeof x !== "object") continue;
    const rec = x as Record<string, unknown>;
    if (typeof rec.item !== "string" || !rec.item.trim()) continue;
    out.push({
      item: rec.item.trim(),
      ...(typeof rec.checked === "boolean" ? { checked: rec.checked } : {}),
    });
  }
  return out;
}

const VALID_SCOPES = new Set(["work", "personal"]);
const VALID_PRIORITIES = new Set(["urgent", "high", "medium", "low", ""]);
const VALID_REPEATS = new Set(["daily", "weekdays", "weekly", "monthly", ""]);

function cleanDateField(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  const s = v.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function extractIdToken(v: unknown): string {
  return asStr(v).trim().split(/\s+/)[0]?.toUpperCase() ?? "";
}

function extractGeminiJson(data: Record<string, unknown>): ParsedIntent | null {
  const candidates = data.candidates as { content?: { parts?: { text?: string; thought?: boolean }[] } }[] | undefined;
  const parts = candidates?.[0]?.content?.parts ?? [];
  // Prefer the last non-thought text part so thinking models never break JSON parsing.
  const textPart = [...parts].reverse().find((p) => !p.thought && typeof p.text === "string" && p.text.trim());
  let raw = textPart?.text?.trim() ?? "";
  if (!raw) return null;
  raw = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    const parsed = JSON.parse(raw) as unknown;
    const obj = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!obj || typeof obj !== "object") return null;
    return obj as ParsedIntent;
  } catch {
    return null;
  }
}

function parseIntentText(rawText: string): ParsedIntent | null {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    const obj = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!obj || typeof obj !== "object") return null;
    return obj as ParsedIntent;
  } catch {
    return null;
  }
}

async function callPresetRouteForTelegram(
  route: BrokeredAiRoute,
  systemPrompt: string,
  userText: string,
  media: { base64: string; mimeType: string } | null,
  useSmart: boolean,
): Promise<ParsedIntent | null> {
  if (media) {
    if (route.provider !== "gemini" || route.protocol !== "generate_content") return null;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(route.model)}:generateContent`;
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", "x-goog-api-key": route.api_key },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [
          {
            role: "user",
            parts: [{ inline_data: { mime_type: media.mimeType, data: media.base64 } }, { text: userText }],
          },
        ],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.1,
          maxOutputTokens: useSmart ? 4096 : 2048,
        },
      }),
    }).catch(() => null);
    if (!res?.ok) {
      await res?.body?.cancel().catch(() => undefined);
      return null;
    }
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return data ? extractGeminiJson(data) : null;
  }

  const wire = buildProviderRequest(
    { provider: route.provider, protocol: route.protocol, model: route.model, account_id: route.account_id },
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userText },
    ],
    2048,
  );
  if (!wire) return null;
  const headers: Record<string, string> = { "Content-Type": wire.contentType };
  if (wire.auth === "x-goog-api-key") headers["x-goog-api-key"] = route.api_key;
  else headers.Authorization = `Bearer ${route.api_key}`;
  const res = await fetch(wire.url, {
    method: wire.method,
    redirect: wire.redirect,
    headers,
    body: wire.body,
  }).catch(() => null);
  if (!res) return null;
  const raw = await res.text().catch(() => "");
  const reply = parseProviderReply(
    { provider: route.provider, protocol: route.protocol, model: route.model },
    res.status,
    raw,
  );
  return reply.kind === "accepted" ? parseIntentText(reply.reply) : null;
}

type PresetParseResult = { kind: "ok"; intent: ParsedIntent } | { kind: "no_preset" | "no_multimodal" | "failed" };

async function parseWithPreset(
  env: Env,
  ws: Db,
  userId: string,
  tz: string,
  text: string,
  media: { base64: string; mimeType: string } | null,
  useSmart = false,
): Promise<PresetParseResult> {
  let presetRoutes: BrokeredAiRoute[] = [];
  try {
    const resolved = await resolveJobAiRoutes(env, userId, "interactive");
    presetRoutes = resolved.stages.task_note_extraction?.routes ?? [];
  } catch {
    return { kind: "failed" };
  }
  if (!presetRoutes.length) return { kind: "no_preset" };
  if (media && !presetRoutes.some((r) => r.provider === "gemini" && r.protocol === "generate_content")) {
    return { kind: "no_multimodal" };
  }

  const [personalNotes, recentTasks] = await Promise.all([
    listPersonalNotes(ws, { limit: 20 }),
    ws.all(
      "SELECT id, title, scope, status FROM tasks WHERE status NOT IN ('completed', 'cancelled') ORDER BY updated_at DESC LIMIT 20",
    ),
  ]);
  const lp = localParts(Date.now(), tz);
  const notesHint = personalNotes.map((n) => `${n.id}: ${n.title}`).join("; ") || "none";
  const tasksHint =
    recentTasks.map((t) => `${str(t.id)} (${str(t.scope) || "work"}): ${str(t.title)}`).join("; ") || "none";
  const systemPrompt = [
    "You are the command parser for Work Briefing, a personal, work & money assistant.",
    `Current local date & time: ${lp.day} ${lp.hhmm} (${tz}).`,
    `Existing personal lists (P-xxx): ${notesHint}.`,
    `Recent open tasks (T-xxx): ${tasksHint}.`,
    "Convert the user's message, voice note, or receipt/bank SMS screenshot into ONE JSON object with `action` and relevant fields.",
    "Task & briefing actions:",
    "- add_task: new work or personal task (title, scope='personal'|'work', priority='urgent'|'high'|'medium'|'low'|'', due_date='YYYY-MM-DD'|null, planned_date='YYYY-MM-DD'|null, repeat_rule='daily'|'weekdays'|'weekly'|'monthly'|'', checklist_items=[...], notes, optional remind_at='YYYY-MM-DD HH:MM'). Infer priority from urgency words ('today'/'urgent'/'ASAP' -> urgent/high, 'within 3 days' -> medium/high).",
    "- add_reminder: timed reminder at a specific clock time (title, remind_at='YYYY-MM-DD HH:MM' in user local time, repeat_rule, optional target_id for linked task).",
    "- update_list: add or check off items on an existing personal list (P-xxx) or task (T-xxx), or create a new list if none matches (target_id, title, checklist_items, toggle_items=[{item, checked}], notes).",
    "- complete_task: mark a task done (target_id).",
    "- reschedule_today: move today's tasks to another date (to_date='YYYY-MM-DD', max_priority='medium'|'low'|'high').",
    "- get_brief: user asks for today's focus/brief/meetings.",
    "- get_personal: user asks for personal tasks/lists.",
    "- get_reminders: user asks for upcoming reminders.",
    "- get_context: user asks about a person, project, meeting, or what they promised (query).",
    "- search: user asks to look up items like medicines/shopping/specific tasks (query).",
    "- update_notifications: user wants to change reminder times or toggle alerts (notification_patch with keys from: enabled, telegram_auto_ai, meeting_reminders, meeting_minutes_before, meeting_context_on_first, calendar_change_alerts, morning_digest, morning_time, midday_nudge, midday_time, evening_checkin, evening_time, quiet_start, quiet_end, money_bill_alerts, money_pace_alerts, money_budget_alerts, money_weekly_digest, money_weekly_day, money_post_log_pulse).",
    MONEY_TELEGRAM_PROMPT_RULES,
    // Resolve references locally after parsing; the model does not need a financial directory.
    "Explicit account names, aliases and IDs all count as account mentions, not just Bank/bKash/Cash. Copy them as given. Never guess a Money action or target. For bill payment require an explicit BL-xxx ID; otherwise use chat to ask for the ID from /bills.",
    "- chat: fallback brief answer if nothing above applies (reply).",
    "Return ONLY valid JSON. Never include markdown fences or extra text.",
  ].join("\n");

  const mediaHint = media?.mimeType.startsWith("image/")
    ? "Read the receipt or bank/bKash SMS screenshot carefully and extract the exact transaction(s) or intent as JSON."
    : "Listen to the voice note carefully and extract the exact user intent as JSON.";
  const userText = text ? `User message: ${text}` : mediaHint;

  for (const route of presetRoutes) {
    const parsed = await callPresetRouteForTelegram(route, systemPrompt, userText, media, useSmart);
    if (parsed) return { kind: "ok", intent: parsed };
  }
  return { kind: "failed" };
}

export async function formatTodayBriefHtml(
  ws: Db,
  tz: string,
  heading = "Today's Focus",
  preloadedSettings?: Settings,
): Promise<string> {
  const settings = preloadedSettings ?? (await loadSettings(ws)).settings;
  const b = await brief(ws, settings);
  const allOpen = Object.values(b.tiers).flat();
  const focusNow = [
    ...b.tiers.now,
    ...allOpen.filter(
      (t) => t.kind === "review" && t.re_review && t.tier !== "now" && t.tier !== "later" && t.tier !== "stale",
    ),
  ];
  const personalToday = allOpen.filter(
    (t) =>
      t.scope === "personal" &&
      !focusNow.some((x) => x.id === t.id) &&
      (t.priority === "urgent" ||
        t.priority === "high" ||
        (t.due_date ? dueDay(t.due_date, tz) === b.today : false) ||
        t.planned_date === b.today),
  );
  const todaysMeetings = b.upcoming_meetings.filter((m) => m.day === b.today);
  const pinnedNotes = b.personal_notes.filter((n) => n.pinned);
  const firstReviews = allOpen.filter(
    (t) => t.kind === "review" && !t.re_review && (t.tier === "now" || t.tier === "today"),
  );

  const lines: string[] = [`<b>${escHtml(heading)}</b> (${escHtml(b.today)})`];
  if (todaysMeetings.length) {
    lines.push("\n<b>Meetings today</b>");
    for (const m of todaysMeetings.slice(0, 6)) {
      const t = m.all_day ? "All day" : (formatLocalTime(m.start, tz).split(",").pop()?.trim() ?? "");
      lines.push(`• ${escHtml(t)} ${escHtml(m.title)}`);
    }
  }
  if (focusNow.length) {
    lines.push("\n<b>Needs attention</b>");
    for (const t of focusNow.slice(0, 6)) {
      const tag = t.scope === "personal" ? "[Personal] " : t.re_review ? "[Follow-up] " : "";
      lines.push(`• ${tag}${escHtml(t.title)} <code>${t.id}</code>`);
    }
  }
  if (personalToday.length) {
    lines.push("\n<b>Personal priority &amp; today</b>");
    for (const t of personalToday.slice(0, 5)) {
      const prog = t.checklist.total ? ` (${t.checklist.done}/${t.checklist.total})` : "";
      lines.push(`• ${escHtml(t.title)}${prog} <code>${t.id}</code>`);
    }
  }
  if (firstReviews.length) {
    lines.push(`\nPR reviews waiting: <b>${firstReviews.length}</b>`);
  }
  if (pinnedNotes.length) {
    lines.push("\n<b>Pinned lists</b>");
    for (const n of pinnedNotes.slice(0, 4)) {
      const prog = n.checklist.total ? ` (${n.checklist.done}/${n.checklist.total})` : "";
      lines.push(`• ${escHtml(n.title)}${prog} <code>${n.id}</code>`);
    }
  }
  if (!todaysMeetings.length && !focusNow.length && !personalToday.length) {
    lines.push("\nAll clear for today.");
  }
  return lines.join("\n");
}

async function formatPersonalHtml(ws: Db, settings: Settings): Promise<string> {
  const b = await brief(ws, settings);
  const personalTasks = Object.values(b.tiers)
    .flat()
    .filter((t) => t.scope === "personal");
  const lines = ["<b>Personal tasks &amp; lists</b>"];
  if (personalTasks.length) {
    lines.push("\n<b>Tasks</b>");
    for (const t of personalTasks.slice(0, 12)) {
      const meta = [
        t.priority,
        t.due_date ? `due ${dueDay(t.due_date, settings.user.timezone)}` : "",
        t.checklist.total ? `${t.checklist.done}/${t.checklist.total}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      lines.push(`• ${escHtml(t.title)}${meta ? ` (${escHtml(meta)})` : ""} <code>${t.id}</code>`);
    }
  } else {
    lines.push("\nNo open personal tasks.");
  }
  if (b.personal_notes.length) {
    lines.push("\n<b>Lists &amp; notes</b>");
    for (const n of b.personal_notes.slice(0, 8)) {
      const items = parseChecklist(n.body);
      lines.push(`• <b>${escHtml(n.title)}</b> <code>${n.id}</code>`);
      if (items.length) {
        const unchecked = items.filter((i) => !i.checked).slice(0, 6);
        for (const it of unchecked) lines.push(`   ☐ ${escHtml(it.text)}`);
        if (!unchecked.length) lines.push("   ✓ All items checked");
      } else if (n.body) {
        lines.push(`   ${escHtml(n.body.slice(0, 140))}`);
      }
    }
  }
  return lines.join("\n");
}

async function formatRemindersHtml(ws: Db, tz: string): Promise<string> {
  const items = await listReminders(ws, { limit: 15 });
  if (!items.length) return "No upcoming reminders.";
  const lines = ["<b>Upcoming reminders</b>"];
  for (const r of items) {
    const rep = r.repeat_rule ? ` (${r.repeat_rule})` : "";
    lines.push(`• ${escHtml(formatLocalTime(r.remind_at, tz))}: ${escHtml(r.title)}${rep} <code>${r.id}</code>`);
  }
  return lines.join("\n");
}

async function formatContextHtml(ws: Db, settings: Settings, query: string): Promise<string> {
  const ctx = await getContext(ws, settings, { query });
  const lines = [`<b>Context: ${escHtml(query)}</b>`];
  if (ctx.open_tasks.length) {
    lines.push("\n<b>Open tasks &amp; commitments</b>");
    for (const t of ctx.open_tasks.slice(0, 6)) {
      const who = t.requester ? ` (for ${escHtml(t.requester)})` : "";
      lines.push(`• ${escHtml(t.title)}${who} <code>${t.id}</code>`);
    }
  }
  if (ctx.waiting_on_others.length) {
    lines.push("\n<b>Waiting on others</b>");
    for (const w of ctx.waiting_on_others.slice(0, 4)) {
      lines.push(`• ${escHtml(w.title)}${w.who ? ` (${escHtml(w.who)})` : ""}`);
    }
  }
  if (ctx.meetings.length) {
    lines.push("\n<b>Recent meetings</b>");
    for (const m of ctx.meetings.slice(0, 3)) {
      lines.push(`• <b>${escHtml(m.title)}</b> (${escHtml(m.date)})`);
      if (m.decisions.length) lines.push(`  Decision: ${escHtml(m.decisions[0] ?? "")}`);
      else if (m.summary) lines.push(`  ${escHtml(m.summary.slice(0, 140))}`);
    }
  }
  if (ctx.personal_notes.length) {
    lines.push("\n<b>Personal lists</b>");
    for (const n of ctx.personal_notes.slice(0, 4)) {
      lines.push(`• <b>${escHtml(n.title)}</b> <code>${n.id}</code>`);
      for (const it of parseChecklist(n.body).slice(0, 8)) {
        lines.push(`  ${it.checked ? "☑" : "☐"} ${escHtml(it.text)}`);
      }
    }
  }
  if (lines.length === 1) lines.push("\nNo matching tasks, meetings, or lists found.");
  return lines.join("\n");
}

async function formatSearchHtml(ws: Db, settings: Settings, query: string): Promise<string> {
  const [tasksRes, notes] = await Promise.all([
    search(ws, settings, { q: query, status: "active", limit: 8 }),
    listPersonalNotes(ws, { q: query, limit: 6 }),
  ]);
  const lines = [`<b>Results for "${escHtml(query)}"</b>`];
  for (const n of notes) {
    lines.push(`\n<b>${escHtml(n.title)}</b> <code>${n.id}</code>`);
    const items = parseChecklist(n.body);
    if (items.length) {
      for (const it of items) lines.push(`${it.checked ? "☑" : "☐"} ${escHtml(it.text)}`);
    } else if (n.body) {
      lines.push(escHtml(n.body.slice(0, 300)));
    }
  }
  for (const t of tasksRes.tasks) {
    lines.push(`\n<b>${escHtml(t.title)}</b> <code>${t.id}</code>`);
    const items = parseChecklist(t.notes);
    if (items.length) {
      for (const it of items) lines.push(`${it.checked ? "☑" : "☐"} ${escHtml(it.text)}`);
    } else if (t.notes) {
      lines.push(escHtml(t.notes.slice(0, 260)));
    }
  }
  if (lines.length === 1) return formatContextHtml(ws, settings, query);
  return lines.join("\n");
}

async function executeIntent(
  env: Env,
  user: User,
  ws: Db,
  settings: Settings,
  intent: ParsedIntent,
): Promise<{ html: string; buttons?: InlineButton[][] }> {
  const tz = settings.user.timezone;
  const rawScope = asStr(intent.scope).trim().toLowerCase();
  const safeScope = (VALID_SCOPES.has(rawScope) ? rawScope : "personal") as "work" | "personal";
  const rawPriority = asStr(intent.priority).trim().toLowerCase();
  const safePriority = (VALID_PRIORITIES.has(rawPriority) ? rawPriority : "") as
    | "urgent"
    | "high"
    | "medium"
    | "low"
    | "";
  const rawRepeat = asStr(intent.repeat_rule).trim().toLowerCase();
  const safeRepeat = (VALID_REPEATS.has(rawRepeat) ? rawRepeat : "") as
    | "daily"
    | "weekdays"
    | "weekly"
    | "monthly"
    | "";
  const safeChecklist = asStrArray(intent.checklist_items);
  const safeToggles = asToggleArray(intent.toggle_items);
  const safeNotes = asStr(intent.notes).trim();

  switch (intent.action) {
    case "add_task": {
      const title = asStr(intent.title).trim();
      if (!title) return { html: "Could not tell what task to add. Try again with a short title." };
      const task = await addTask(
        ws,
        {
          title,
          scope: safeScope,
          priority: safePriority,
          due_date: cleanDateField(intent.due_date),
          planned_date: cleanDateField(intent.planned_date),
          repeat_rule: safeRepeat,
          notes: safeNotes,
          ...(safeChecklist.length ? { checklist_items: safeChecklist } : {}),
        },
        "bot",
      );
      let remLine = "";
      const remindAt = asStr(intent.remind_at).trim();
      if (remindAt || (intent.remind_at != null && typeof intent.remind_at !== "string")) {
        let parsedTime: string | undefined;
        try {
          parsedTime = localDateTimeToUtcIso(remindAt, tz);
          const rem = await addReminder(ws, tz, {
            title,
            remind_at: remindAt,
            task_id: task.id,
            repeat_rule: safeRepeat,
          });
          remLine = `\nReminder set for <b>${escHtml(formatLocalTime(rem.remind_at, tz))}</b> (<code>${rem.id}</code>).`;
        } catch (err) {
          const invalidTime = !parsedTime && err instanceof HttpError && err.status === 422;
          const outcome = invalidTime
            ? "Reminder not set: invalid time."
            : "Reminder unconfirmed. Check /reminders (up to 15 shown). Only retry if you confirm it's missing.";
          remLine = `\n${outcome} Reminder only: <code>/ai remind me about ${task.id} at [date and time]</code>.`;
        }
      }
      const meta = [
        task.scope === "personal" ? "Personal" : "Work",
        task.priority || "auto",
        task.due_date ? `due ${dueDay(task.due_date, tz)}` : "",
        task.checklist.total ? `${task.checklist.total} items` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        html: `Added <b>${escHtml(task.title)}</b> <code>${task.id}</code>\n${escHtml(meta)}${remLine}`,
        buttons: [[{ text: "Mark done", callback_data: `task:done:${task.id}` }]],
      };
    }
    case "add_reminder": {
      const title = asStr(intent.title).trim();
      const remindAt = asStr(intent.remind_at).trim();
      if (!title || !remindAt) return { html: "Please include what to remind you about and when." };
      const linkedTaskId = extractIdToken(intent.target_id);
      const rem = await addReminder(ws, tz, {
        title,
        remind_at: remindAt,
        notes: safeNotes,
        ...(/^[TFLW]-\d{1,6}$/.test(linkedTaskId) ? { task_id: linkedTaskId } : {}),
        repeat_rule: safeRepeat,
      });
      return {
        html: `Reminder set: <b>${escHtml(rem.title)}</b>\nAt <b>${escHtml(formatLocalTime(rem.remind_at, tz))}</b> <code>${rem.id}</code>`,
      };
    }
    case "update_list": {
      const tid = extractIdToken(intent.target_id);
      if (/^P-\d{1,6}$/.test(tid)) {
        const updated = await editPersonalNote(ws, tid, {
          ...(safeChecklist.length ? { add_items: safeChecklist } : {}),
          ...(safeToggles.length ? { toggle_items: safeToggles } : {}),
          ...(safeNotes ? { append_body: safeNotes } : {}),
        });
        const items = parseChecklist(updated.body)
          .map((i) => `${i.checked ? "☑" : "☐"} ${escHtml(i.text)}`)
          .join("\n");
        return {
          html: `Updated <b>${escHtml(updated.title)}</b> <code>${updated.id}</code> (${updated.checklist.done}/${updated.checklist.total})\n${items}`,
        };
      }
      if (/^[TFLW]-\d{1,6}$/.test(tid)) {
        const row = await ws.one("SELECT revision FROM tasks WHERE id = ?", [tid]);
        if (!row) return { html: `Task ${tid} was not found.` };
        const updated = await editTask(
          ws,
          tid,
          {
            revision: Number(row.revision) || 1,
            ...(safeChecklist.length ? { add_checklist_items: safeChecklist } : {}),
            ...(safeToggles.length ? { toggle_checklist_items: safeToggles } : {}),
            ...(safeNotes ? { append_notes: safeNotes } : {}),
          },
          "bot",
        );
        return {
          html: `Updated <b>${escHtml(updated.title)}</b> <code>${updated.id}</code> (${updated.checklist.done}/${updated.checklist.total})`,
        };
      }
      const created = await addPersonalNote(ws, {
        title: asStr(intent.title).trim() || "Personal list",
        body: safeNotes,
        items: safeChecklist,
        pinned: true,
      });
      return {
        html: `Created list <b>${escHtml(created.title)}</b> <code>${created.id}</code> (${created.checklist.total} items)`,
      };
    }
    case "complete_task": {
      const tid = extractIdToken(intent.target_id);
      if (!/^[TFLW]-\d{1,6}$/.test(tid)) return { html: "Tell me which task ID (for example T-064) to mark done." };
      const row = await ws.one("SELECT revision FROM tasks WHERE id = ?", [tid]);
      if (!row) return { html: `Task ${tid} was not found.` };
      const done = await setStatus(ws, tid, Number(row.revision) || 1, "complete", "bot", undefined, tz);
      return { html: `Done: <b>${escHtml(done.title)}</b> <code>${done.id}</code>` };
    }
    case "reschedule_today": {
      const localToday = localParts(Date.now(), tz).day;
      const toDate = cleanDateField(intent.to_date) ?? addCalendarDays(localToday, 1);
      const rawMax = asStr(intent.max_priority).trim().toLowerCase();
      const safeMax = (
        rawMax === "urgent" || rawMax === "high" || rawMax === "medium" || rawMax === "low" ? rawMax : "medium"
      ) as "urgent" | "high" | "medium" | "low";
      const res = await bulkReschedule(ws, settings, { to_date: toDate, max_priority: safeMax }, "bot");
      return { html: `Moved <b>${res.count}</b> task${res.count === 1 ? "" : "s"} to <b>${escHtml(res.to_date)}</b>.` };
    }
    case "update_notifications": {
      const patch =
        intent.notification_patch &&
        typeof intent.notification_patch === "object" &&
        !Array.isArray(intent.notification_patch)
          ? intent.notification_patch
          : null;
      if (!patch || !Object.keys(patch).length) {
        return { html: "Tell me which notification setting you want to change." };
      }
      const updated = await updateNotificationSettings(env, user, ws, patch);
      return {
        html:
          `Updated notification settings.\n` +
          `Meetings: ${updated.meeting_reminders ? updated.meeting_minutes_before.map((m) => `${m}m`).join(", ") : "off"}\n` +
          `Morning: ${updated.morning_digest ? updated.morning_time : "off"} · Evening: ${updated.evening_checkin ? updated.evening_time : "off"}`,
      };
    }
    case "get_brief":
      return { html: await formatTodayBriefHtml(ws, tz, "Today's Focus", settings) };
    case "get_personal":
      return { html: await formatPersonalHtml(ws, settings) };
    case "get_reminders":
      return { html: await formatRemindersHtml(ws, tz) };
    case "get_context":
      return { html: await formatContextHtml(ws, settings, asStr(intent.query)) };
    case "search":
      return { html: await formatSearchHtml(ws, settings, asStr(intent.query)) };
    default:
      return {
        html: escHtml(asStr(intent.reply).trim() || "Got it. Try /today, /personal, /reminders, or /ai <message>."),
      };
  }
}

async function claimUpdateDedup(ws: Db, updateId: unknown): Promise<boolean> {
  if (typeof updateId !== "number" || !Number.isFinite(updateId)) return true;
  const rows = await ws.all(
    "INSERT OR IGNORE INTO notification_log (dedup_key, sent_at) VALUES (?, ?) RETURNING dedup_key",
    [`tgupd:${updateId}`, now()],
  );
  return rows.length > 0;
}

async function handleCallback(env: Env, cb: Record<string, unknown>, updateId: unknown): Promise<void> {
  const cbId = String(cb.id ?? "");
  const data = String(cb.data ?? "");
  const msg = cb.message as Record<string, unknown> | undefined;
  const chat = msg?.chat as Record<string, unknown> | undefined;
  const from = cb.from as Record<string, unknown> | undefined;
  const chatId = String(chat?.id ?? "");
  const chatType = String(chat?.type ?? "");
  const fromId = String(from?.id ?? "");
  const messageId = msg?.message_id;
  if (!chatId || !data) return;

  if (chatType !== "private" || !fromId || fromId !== chatId) {
    await tgCall(env, "answerCallbackQuery", {
      callback_query_id: cbId,
      text: "Only private chats with your linked account are allowed.",
      show_alert: true,
    }).catch(() => undefined);
    return;
  }

  try {
    const found = await userForChat(env, chatId, fromId);
    if (!found) {
      await tgCall(env, "answerCallbackQuery", { callback_query_id: cbId, text: "Account not linked." }).catch(
        () => undefined,
      );
      return;
    }
    const { ws } = found;
    if (!(await claimUpdateDedup(ws, updateId))) {
      await tgCall(env, "answerCallbackQuery", { callback_query_id: cbId, text: "Already handled" }).catch(
        () => undefined,
      );
      return;
    }
    const { settings } = await loadSettings(ws);
    const tz = settings.user.timezone;

    let answerText = "Updated";
    if (data.startsWith("rem:done:")) {
      const rest = data.slice("rem:done:".length);
      const colonIdx = rest.indexOf(":");
      const rid = colonIdx === -1 ? rest : rest.slice(0, colonIdx);
      const expectedMs = colonIdx === -1 ? Number.NaN : Number(rest.slice(colonIdx + 1));
      const expectedIso = Number.isFinite(expectedMs) ? new Date(expectedMs).toISOString() : undefined;
      const { reminder: rem, alreadyHandled } = await completeReminder(ws, rid, tz, expectedIso);
      if (alreadyHandled) {
        answerText = "Already handled";
      } else {
        answerText = rem.repeat_rule ? `Done! Next: ${formatLocalTime(rem.remind_at, tz)}` : "Marked done";
      }
    } else if (data.startsWith("rem:at:") || data.startsWith("rem:snooze:") || data.startsWith("rem:tomorrow:")) {
      const match = /^rem:at:(R-\d+):(-?\d+):(\d+):(15|60|am)$/.exec(data);
      const due = new Date(Number(match?.[2]));
      const sent = new Date(Number(match?.[3]));
      if (!match?.[1] || !Number.isFinite(due.getTime()) || !Number.isFinite(sent.getTime())) {
        // Legacy buttons have no occurrence identity. Leave Done available on the original message.
        await tgCall(env, "answerCallbackQuery", {
          callback_query_id: cbId,
          text: "Outdated button. Check /reminders.",
        });
        return;
      }
      const tomorrow = match[4] === "am";
      const next = tomorrow
        ? localDateTimeToUtcIso(`${addCalendarDays(localParts(Date.now(), tz).day, 1)} 09:00`, tz)
        : new Date(Date.now() + Number(match[4]) * 60_000).toISOString();
      const changed = await snoozeSentReminder(ws, match[1], due.toISOString(), sent.toISOString(), next, tz);
      answerText = changed ? `${tomorrow ? "Moved" : "Snoozed"} to ${formatLocalTime(next, tz)}` : "Already handled";
    } else if (data.startsWith("task:done:")) {
      const tid = data.slice("task:done:".length);
      const tRow = await ws.one("SELECT revision, status FROM tasks WHERE id = ?", [tid]);
      if (tRow && !["completed", "cancelled"].includes(str(tRow.status))) {
        await setStatus(ws, tid, Number(tRow.revision) || 1, "complete", "bot", undefined, tz);
        answerText = `${tid} marked done`;
      } else {
        answerText = `${tid} already closed`;
      }
    } else if (data === "eod:rollover") {
      const tomorrow = addCalendarDays(localParts(Date.now(), tz).day, 1);
      const res = await bulkReschedule(ws, settings, { to_date: tomorrow, max_priority: "medium" }, "bot");
      answerText = `Moved ${res.count} task${res.count === 1 ? "" : "s"} to tomorrow`;
    } else {
      const moneyRes = await handleMoneyCallback(ws, settings, data);
      if (moneyRes === null) {
        await tgCall(env, "answerCallbackQuery", { callback_query_id: cbId }).catch(() => undefined);
        return;
      }
      answerText = moneyRes;
    }

    await tgCall(env, "answerCallbackQuery", { callback_query_id: cbId, text: answerText }).catch(() => undefined);
    if (messageId) {
      // Preserve remaining rows on multi-item bill / rollover messages instead of wiping the entire keyboard!
      const existingMarkup = msg?.reply_markup as { inline_keyboard?: InlineButton[][] } | undefined;
      const existingRows = Array.isArray(existingMarkup?.inline_keyboard) ? existingMarkup.inline_keyboard : [];
      const remainingRows =
        existingRows.length > 1 ? existingRows.filter((row) => !row.some((btn) => btn.callback_data === data)) : [];
      await tgCall(env, "editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: remainingRows },
      }).catch(() => undefined);
    }
    await sendTelegram(env, chatId, `✓ ${escHtml(answerText)}`).catch(() => undefined);
  } catch (err) {
    console.error("telegram callback error", err instanceof Error ? err.message : "unknown");
    const safeMsg = err instanceof HttpError ? err.message.slice(0, 160) : "Action failed. Please try again.";
    await tgCall(env, "answerCallbackQuery", {
      callback_query_id: cbId,
      text: safeMsg,
      show_alert: true,
    }).catch(() => undefined);
  }
}

export function parseTelegramCommand(text: string): { cmd: string; arg: string } | null {
  const m = text.trim().match(/^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (!m) return null;
  return { cmd: `/${(m[1] ?? "").toLowerCase()}`, arg: (m[2] ?? "").trim() };
}

export async function armSmartCapture(ws: Db, nowMs = Date.now()): Promise<void> {
  const expiresAt = new Date(nowMs + AI_ARM_TTL_MS).toISOString();
  await ws.many([
    { sql: "DELETE FROM notification_log WHERE dedup_key = ?", args: [AI_ARM_KEY] },
    {
      sql: `INSERT INTO notification_log (dedup_key, sent_at) VALUES (?, ?)
            ON CONFLICT(dedup_key) DO UPDATE SET sent_at = excluded.sent_at`,
      args: [SMART_ARM_KEY, expiresAt],
    },
  ]);
}

export async function consumeSmartCapture(ws: Db, nowMs = Date.now()): Promise<boolean> {
  const row = await ws.one("DELETE FROM notification_log WHERE dedup_key = ? RETURNING sent_at", [SMART_ARM_KEY]);
  if (!row) return false;
  const expiresMs = Date.parse(str(row.sent_at));
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

export async function armAiCapture(ws: Db, nowMs = Date.now()): Promise<void> {
  const expiresAt = new Date(nowMs + AI_ARM_TTL_MS).toISOString();
  await ws.many([
    { sql: "DELETE FROM notification_log WHERE dedup_key = ?", args: [SMART_ARM_KEY] },
    {
      sql: `INSERT INTO notification_log (dedup_key, sent_at) VALUES (?, ?)
            ON CONFLICT(dedup_key) DO UPDATE SET sent_at = excluded.sent_at`,
      args: [AI_ARM_KEY, expiresAt],
    },
  ]);
}

export async function disarmAiCapture(ws: Db): Promise<void> {
  await ws.run("DELETE FROM notification_log WHERE dedup_key IN (?, ?)", [AI_ARM_KEY, SMART_ARM_KEY]);
}

export async function consumeAiCapture(ws: Db, nowMs = Date.now()): Promise<boolean> {
  const row = await ws.one("DELETE FROM notification_log WHERE dedup_key = ? RETURNING sent_at", [AI_ARM_KEY]);
  if (!row) return false;
  const expiresMs = Date.parse(str(row.sent_at));
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

export async function isAiCaptureArmed(ws: Db, nowMs = Date.now()): Promise<boolean> {
  const rows = await ws.all("SELECT sent_at FROM notification_log WHERE dedup_key IN (?, ?)", [
    AI_ARM_KEY,
    SMART_ARM_KEY,
  ]);
  return rows.some((row) => {
    const expiresMs = Date.parse(str(row.sent_at));
    return Number.isFinite(expiresMs) && expiresMs > nowMs;
  });
}

export async function handleTelegramWebhook(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET?.trim() ?? "";
  const givenSecret = req.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (!expectedSecret || !same(givenSecret, expectedSecret)) {
    return json({ error: "forbidden" }, 403);
  }

  let update: Record<string, unknown>;
  try {
    const parsed = (await req.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ ok: true });
    update = parsed as Record<string, unknown>;
  } catch {
    return json({ ok: true });
  }

  if (update.callback_query && typeof update.callback_query === "object") {
    await handleCallback(env, update.callback_query as Record<string, unknown>, update.update_id);
    return json({ ok: true });
  }

  const message = update.message as Record<string, unknown> | undefined;
  if (!message) return json({ ok: true });
  const chat = message.chat as Record<string, unknown> | undefined;
  const from = message.from as Record<string, unknown> | undefined;
  const chatId = String(chat?.id ?? "");
  const chatType = String(chat?.type ?? "");
  const fromId = String(from?.id ?? "");
  if (!chatId) return json({ ok: true });

  // Only private 1-on-1 chats are permitted; reject groups/channels to protect private workspace data.
  if (chatType !== "private" || !fromId || fromId !== chatId) {
    return json({ ok: true });
  }

  const text = String(message.text ?? message.caption ?? "").trim();
  const voice = (message.voice ?? message.audio) as Record<string, unknown> | undefined;
  const photoFileId = pickTelegramPhotoFileId(message.photo);
  const parsed = parseTelegramCommand(text);

  try {
    // Handle one-time verification linking via `/start wbtg_...`
    if (parsed?.cmd === "/start" && parsed.arg.startsWith("wbtg_")) {
      const linked = await consumeLinkToken(
        env,
        parsed.arg,
        chatId,
        fromId || chatId,
        String(from?.username ?? ""),
        String(from?.first_name ?? ""),
        update.update_id,
        message.message_id,
      );
      if (linked.ok) {
        await sendTelegram(
          env,
          chatId,
          `<b>Linked!</b> Your Telegram account is now connected to Work Briefing (${escHtml(linked.user.email)}).\nSend /help to see commands.`,
        );
      } else {
        await sendTelegram(env, chatId, escHtml(linked.message));
      }
      return json({ ok: true });
    }

    const found = await userForChat(env, chatId, fromId);
    if (!found) {
      if (parsed?.cmd === "/start" || parsed?.cmd === "/help") {
        await sendTelegram(
          env,
          chatId,
          "To connect this bot, open Work Briefing -> <b>Settings -> Notifications -> Telegram bot</b> and click <b>Generate link code</b>.",
        );
      }
      return json({ ok: true });
    }

    const { user, ws } = found;
    const firstDelivery = await claimUpdateDedup(ws, update.update_id);
    const deliveryKey = await captureKey(found.user.id, chatId, update.update_id, message.message_id);
    const oldMessage = typeof message.date === "number" && message.date * 1000 <= Date.now() - CAPTURE_TTL_MS;
    // Normally the existing dedup gate suppresses duplicates. Only a saved Money capture
    // can resume; never run the model or other actions on a known repeat.
    let prior: Awaited<ReturnType<typeof readCapture>> = null;
    try {
      if (deliveryKey && (!firstDelivery || oldMessage || message.date === undefined))
        prior = await readCapture(ws, deliveryKey);
    } catch {
      await sendTelegram(
        env,
        chatId,
        "Could not verify this delivery. Nothing new was attempted. Check the ledger before sending a new Money message.",
      ).catch(() => undefined);
      return json({ ok: true });
    }
    if (!firstDelivery && !prior) return json({ ok: true });
    if (prior && deliveryKey) {
      if (prior !== "sent") {
        try {
          const { settings } = await loadSettings(ws);
          await deliverMoneyCapture(ws, settings, env, chatId, deliveryKey, prior);
        } catch {
          await sendTelegram(
            env,
            chatId,
            "Could not verify this saved Money capture. Check the ledger before sending a new request.",
          ).catch(() => undefined);
        }
      }
      return json({ ok: true });
    }
    const { settings } = await loadSettings(ws);

    async function startCapture(items: unknown, smart: boolean) {
      if (!deliveryKey || oldMessage) {
        await sendTelegram(
          env,
          chatId,
          "Money couldn't verify a current delivery for this capture. Nothing new was posted. Check the ledger before sending a new request.",
        );
        return;
      }
      try {
        const saved = await saveCapture(ws, deliveryKey, items, smart, settings);
        await deliverMoneyCapture(ws, settings, env, chatId, deliveryKey, saved);
      } catch (err) {
        // The pending record may have committed even if storage did not acknowledge it.
        // A repeat of THIS delivery might resume it; never suggest posting a fresh message.
        const message =
          err instanceof HttpError
            ? err.message
            : "Could not confirm this Money capture. Check the ledger before sending a new request.";
        await sendTelegram(env, chatId, escHtml(message)).catch(() => undefined);
      }
    }
    const tz = settings.user.timezone;

    const autoAiStatus =
      settings.notifications.telegram_auto_ai === false
        ? "Auto-AI is off. Plain text, voice notes, and photos need /ai or /smart for AI parsing."
        : "Auto-AI is on. Plain text, voice notes, and photos are automatically sent to your assigned AI preset for parsing.";
    const autoAiSetting = "Settings → Telegram AI &amp; Money alerts → Auto-parse plain Telegram messages";

    if (parsed?.cmd === "/start" || parsed?.cmd === "/help") {
      await sendTelegram(
        env,
        chatId,
        [
          `<b>Work Briefing Bot</b> (connected for ${escHtml(String(from?.first_name ?? "you"))})`,
          "",
          "<b>AI capture (uses your assigned Interactive preset):</b>",
          autoAiStatus,
          `Change it in ${autoAiSetting}.`,
          "• Use <code>/ai &lt;message&gt;</code> or <code>/smart &lt;message&gt;</code> to parse with your assigned AI preset.",
          "• Send /ai or /smart alone to capture the next text, voice note, or photo within 5 minutes. /cancel ends only that window, not Auto-AI.",
          '• Examples: <i>"spent 450 uber bkash"</i>, <i>"withdrew 10k from city bank"</i>, <i>"plan 15k car service next month"</i>, <i>"can I afford a 6500 headphone?"</i>, <i>"remind me at 6pm to buy Napa"</i>',
          "",
          "<b>Instant commands (no AI):</b>",
          "/money · /bills · /spend 450 lunch bkash · /today · /personal · /reminders · /done T-064 · /context &lt;topic&gt; · /cancel",
        ].join("\n"),
      );
      return json({ ok: true });
    }
    if (parsed?.cmd === "/money") {
      await sendTelegram(env, chatId, await formatMoneySummaryHtml(ws, settings, parsed.arg || undefined));
      return json({ ok: true });
    }
    if (parsed?.cmd === "/bills") {
      const out = await formatBillsHtml(ws, settings);
      await sendTelegram(env, chatId, out.html, out.buttons);
      return json({ ok: true });
    }
    if (parsed?.cmd === "/spend") {
      const command = await quickSpendItem(ws, settings, parsed.arg);
      if (command.item) await startCapture([command.item], false);
      else await sendTelegram(env, chatId, command.html);
      return json({ ok: true });
    }
    if (parsed?.cmd === "/today") {
      await sendTelegram(env, chatId, await formatTodayBriefHtml(ws, tz, "Today's Focus", settings));
      return json({ ok: true });
    }
    if (parsed?.cmd === "/personal") {
      await sendTelegram(env, chatId, await formatPersonalHtml(ws, settings));
      return json({ ok: true });
    }
    if (parsed?.cmd === "/reminders") {
      await sendTelegram(env, chatId, await formatRemindersHtml(ws, tz));
      return json({ ok: true });
    }
    if (parsed?.cmd === "/done") {
      if (!parsed.arg) {
        await sendTelegram(env, chatId, "Usage: <code>/done T-064</code>");
        return json({ ok: true });
      }
      const res = await executeIntent(env, user, ws, settings, { action: "complete_task", target_id: parsed.arg });
      await sendTelegram(env, chatId, res.html);
      return json({ ok: true });
    }
    if (parsed?.cmd === "/context") {
      if (!parsed.arg) {
        await sendTelegram(env, chatId, "Usage: <code>/context &lt;topic or person&gt;</code>");
        return json({ ok: true });
      }
      await sendTelegram(env, chatId, await formatContextHtml(ws, settings, parsed.arg));
      return json({ ok: true });
    }
    if (parsed?.cmd === "/cancel") {
      await disarmAiCapture(ws);
      await sendTelegram(
        env,
        chatId,
        `Cancelled any pending /ai or /smart window. Your setting is unchanged. ${autoAiStatus}\nChange it in ${autoAiSetting}.`,
      );
      return json({ ok: true });
    }

    let aiText = text;
    let useSmart = false;
    const isSmartCmd = parsed?.cmd === "/smart";
    const isAiCmd = parsed?.cmd === "/ai" || parsed?.cmd === "/ask" || parsed?.cmd === "/voice";
    if (isSmartCmd) {
      useSmart = true;
      aiText = parsed.arg;
      if (!aiText && !voice?.file_id && !photoFileId) {
        await armSmartCapture(ws);
        await sendTelegram(
          env,
          chatId,
          "<b>AI capture</b> listening for your next message, voice note, or receipt photo (5 min). Send /cancel to stop.",
        );
        return json({ ok: true });
      }
      await disarmAiCapture(ws);
    } else if (isAiCmd) {
      aiText = parsed.arg;
      if (!aiText && !voice?.file_id && !photoFileId) {
        await armAiCapture(ws);
        await sendTelegram(
          env,
          chatId,
          "AI listening for your next text message, voice note, or photo (5 min). Send /cancel to stop.",
        );
        return json({ ok: true });
      }
      await disarmAiCapture(ws);
    } else if (parsed) {
      await sendTelegram(
        env,
        chatId,
        "Unknown command. Try /money, /bills, /spend, /smart, /today, /personal, /reminders, /done T-064, /context &lt;topic&gt;, or /help.",
      );
      return json({ ok: true });
    } else {
      if (!aiText && !voice?.file_id && !photoFileId) {
        if (await isAiCaptureArmed(ws)) {
          await sendTelegram(env, chatId, "Please send a text message, voice note, or photo (or /cancel to stop).");
        }
        return json({ ok: true });
      }
      const smartArmed = await consumeSmartCapture(ws);
      const aiArmed = await consumeAiCapture(ws);
      useSmart = smartArmed;
      if (!smartArmed && !aiArmed && settings.notifications.telegram_auto_ai === false) {
        await sendTelegram(
          env,
          chatId,
          "Auto-AI is off in Settings. Use <code>/ai &lt;message&gt;</code> or <code>/smart &lt;message&gt;</code>.\nQuick commands: /money · /bills · /spend · /today · /personal · /reminders",
        );
        return json({ ok: true });
      }
    }

    const runAiWork = async () => {
      try {
        let media: { base64: string; mimeType: string } | null = null;
        if (voice?.file_id) {
          media = await downloadTelegramMedia(env, String(voice.file_id), "audio/ogg");
          if (!media) {
            await sendTelegram(env, chatId, "Could not download that voice note (max 2 MB).");
            return;
          }
        } else if (photoFileId) {
          media = await downloadTelegramMedia(env, photoFileId, "image/jpeg");
          if (!media) {
            await sendTelegram(env, chatId, "Could not download that photo (max 2 MB).");
            return;
          }
        }

        const parsedResult = await parseWithPreset(env, ws, user.id, tz, aiText, media, useSmart);
        if (parsedResult.kind !== "ok") {
          const msg =
            parsedResult.kind === "no_preset"
              ? "No AI preset is assigned for Interactive → Task and note extraction. Set one in Settings → AI connections and presets."
              : parsedResult.kind === "no_multimodal"
                ? "Voice notes and photos need a Google Gemini connection in your assigned preset."
                : "AI could not parse that right now. Nothing was saved; please try again.";
          await sendTelegram(env, chatId, msg);
          return;
        }
        const intent = parsedResult.intent;

        if (intent.action === "money_log") {
          await startCapture(intent.items === undefined ? [intent] : intent.items, useSmart);
          return;
        }
        const out = MONEY_ACTIONS.has(intent.action)
          ? await executeMoneyIntent(ws, settings, intent, useSmart)
          : await executeIntent(env, user, ws, settings, intent);
        await sendTelegram(env, chatId, out.html, out.buttons);
      } catch (err) {
        console.error("telegram ai work error", err instanceof Error ? err.message : "unknown");
        const safeMsg = err instanceof HttpError ? err.message : "Unexpected error. Please try again.";
        await sendTelegram(env, chatId, `Could not complete that: ${escHtml(safeMsg)}`).catch(() => undefined);
      }
    };
    if (ctx) {
      ctx.waitUntil(runAiWork());
    } else {
      await runAiWork();
    }
  } catch (err) {
    console.error("telegram webhook error", err instanceof Error ? err.message : "unknown");
    const safeMsg = err instanceof HttpError ? err.message : "Unexpected error. Please try again.";
    await sendTelegram(env, chatId, `Could not complete that: ${escHtml(safeMsg)}`).catch(() => undefined);
  }

  return json({ ok: true });
}
