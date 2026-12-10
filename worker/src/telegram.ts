// Telegram Bot API client, webhook handler, inline callbacks, and Gemini 3.5 Flash Lite parser.

import { parseChecklist } from "../../shared/checklist.ts";
import type { TelegramConnection } from "../../shared/types.ts";
import { getContext } from "./context.ts";
import { type Db, str } from "./db.ts";
import { HttpError, json } from "./http.ts";
import { addPersonalNote, editPersonalNote, listPersonalNotes } from "./personal_notes.ts";
import {
  addReminder,
  completeReminder,
  formatLocalTime,
  listReminders,
  localDateTimeToUtcIso,
  localParts,
  snoozeReminder,
  updateNotificationSettings,
} from "./reminders.ts";
import { addTask, brief, bulkReschedule, editTask, loadSettings, search, setStatus } from "./tasks.ts";
import { control, now, toUser, type User, workspace } from "./users.ts";

const TG_API = "https://api.telegram.org";
const GEMINI_MODEL = "gemini-3.5-flash-lite";

export type InlineButton = { text: string; callback_data?: string; url?: string };

export function escHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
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
    throw new HttpError(502, "telegram_error", String(data.description ?? `Telegram HTTP ${res.status}`));
  }
  return data;
}

export async function sendTelegram(env: Env, chatId: string, html: string, buttons?: InlineButton[][]): Promise<void> {
  await tgCall(env, "sendMessage", {
    chat_id: chatId,
    text: html.slice(0, 4000),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(buttons?.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
  });
}

export async function getTelegramConnection(ws: Db, env: Env): Promise<TelegramConnection> {
  const row = await ws.one("SELECT chat_id, username, first_name, linked_at FROM telegram_connection WHERE id = 1");
  return {
    connected: Boolean(row),
    chat_id: row ? str(row.chat_id) : "",
    username: row ? str(row.username) : "",
    first_name: row ? str(row.first_name) : "",
    linked_at: row ? str(row.linked_at) : "",
    bot_configured: Boolean(env.TELEGRAM_BOT_TOKEN?.trim()),
  };
}

export async function saveTelegramConnection(
  ws: Db,
  chatId: string,
  username = "",
  firstName = "",
): Promise<TelegramConnection> {
  const at = now();
  await ws.run(
    `INSERT INTO telegram_connection (id, chat_id, username, first_name, linked_at)
     VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET chat_id = excluded.chat_id, username = excluded.username,
       first_name = excluded.first_name, linked_at = excluded.linked_at`,
    [chatId, username, firstName, at],
  );
  return { connected: true, chat_id: chatId, username, first_name: firstName, linked_at: at, bot_configured: true };
}

export async function disconnectTelegram(ws: Db): Promise<void> {
  await ws.run("DELETE FROM telegram_connection WHERE id = 1");
}

export async function sendTestTelegram(ws: Db, env: Env): Promise<void> {
  const conn = await getTelegramConnection(ws, env);
  if (!conn.connected) throw new HttpError(422, "not_connected", "Telegram is not linked yet.");
  await sendTelegram(
    env,
    conn.chat_id,
    "<b>Work Briefing connected.</b>\nNotifications, reminders, and voice/text capture are ready.",
  );
}

/** Finds which user owns this Telegram chat_id (or auto-links if the user is the primary account). */
async function userForChat(env: Env, chatId: string): Promise<{ user: User; ws: Db } | null> {
  const users = (await control(env).all("SELECT * FROM users")).map(toUser);
  for (const user of users) {
    const ws = workspace(env, user);
    const row = await ws.one("SELECT chat_id FROM telegram_connection WHERE id = 1");
    if (row && str(row.chat_id) === chatId) return { user, ws };
  }
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function downloadTelegramAudio(env: Env, fileId: string): Promise<{ base64: string; mimeType: string } | null> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return null;
  const info = await tgCall(env, "getFile", { file_id: fileId });
  const filePath = String((info.result as Record<string, unknown> | undefined)?.file_path ?? "");
  if (!filePath) return null;
  const fileRes = await fetch(`${TG_API}/file/bot${token}/${filePath}`);
  if (!fileRes.ok) return null;
  const buf = new Uint8Array(await fileRes.arrayBuffer());
  // Cap audio at 8 MB to stay well inside Worker memory limits.
  if (buf.byteLength > 8_000_000) return null;
  const mimeType = filePath.endsWith(".mp3") ? "audio/mpeg" : filePath.endsWith(".m4a") ? "audio/mp4" : "audio/ogg";
  return { base64: bytesToBase64(buf), mimeType };
}

type ParsedIntent = {
  action:
    | "add_task"
    | "add_reminder"
    | "update_list"
    | "complete_task"
    | "reschedule_today"
    | "update_notifications"
    | "get_brief"
    | "get_personal"
    | "get_reminders"
    | "get_context"
    | "search"
    | "reply";
  reply?: string;
  title?: string;
  scope?: "work" | "personal";
  priority?: "urgent" | "high" | "medium" | "low" | "";
  due_date?: string | null;
  planned_date?: string | null;
  repeat_rule?: "daily" | "weekdays" | "weekly" | "monthly" | "";
  notes?: string;
  checklist_items?: string[];
  remind_at?: string;
  target_id?: string;
  toggle_items?: { item: string | number; checked?: boolean }[];
  query?: string;
  to_date?: string;
  max_priority?: "low" | "medium" | "high" | "urgent";
  notification_patch?: Record<string, unknown>;
};

async function parseWithGemini(
  env: Env,
  ws: Db,
  tz: string,
  text: string,
  audio?: { base64: string; mimeType: string } | null,
): Promise<ParsedIntent | null> {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;

  const nowMs = Date.now();
  const lp = localParts(nowMs, tz);
  const [personalNotes, recentTasks] = await Promise.all([
    listPersonalNotes(ws, { limit: 25 }),
    ws.all(
      "SELECT id, title, scope, priority, due_date FROM tasks WHERE status IN ('open', 'in_progress', 'waiting') ORDER BY updated_at DESC LIMIT 30",
    ),
  ]);

  const contextLines = [
    `Current local date/time: ${lp.day} ${lp.hhmm} (${tz}).`,
    `Open tasks (ID: [scope] title):`,
    ...recentTasks.map((t) => `- ${str(t.id)}: [${str(t.scope) || "work"}] ${str(t.title)}`),
    `Personal lists/notes (ID: title):`,
    ...personalNotes.map((n) => `- ${n.id}: ${n.title}`),
  ].join("\n");

  const systemPrompt = `You parse the user's short Telegram message or voice note into ONE JSON object to act on their Work & Personal Briefing workspace.
Return ONLY valid JSON with no markdown fences or extra text.

Actions:
1. "add_task": create a work or personal task (errands, shopping, medicines, family, bills -> scope="personal"; job/PR/Jira/client -> scope="work").
   Fields: title, scope ("work"|"personal"), priority ("urgent"|"high"|"medium"|"low"|""), due_date ("YYYY-MM-DD"|null), planned_date ("YYYY-MM-DD"|null), repeat_rule ("daily"|"weekdays"|"weekly"|"monthly"|""), notes, checklist_items (string[]), remind_at ("YYYY-MM-DD HH:MM" local time, optional if they asked for a timed reminder too!).
2. "add_reminder": standalone timed reminder without creating a full task (e.g. "remind me at 6pm to call mom").
   Fields: title, remind_at ("YYYY-MM-DD HH:MM" local time), repeat_rule, notes, target_id (optional T-xxx if linked to an existing task).
3. "update_list": add or check/uncheck items on an existing personal list (P-xxx) or task (T-xxx), OR create a new personal list if no match exists (omit target_id to create P-xxx).
   Fields: target_id ("P-xxx" or "T-xxx", optional), title (if creating new), checklist_items (string[] to append), toggle_items ([{"item": "text", "checked": true}]), notes (optional text to append).
4. "complete_task": mark a task done. Fields: target_id ("T-xxx").
5. "reschedule_today": roll unfinished tasks to another date. Fields: to_date ("YYYY-MM-DD"), max_priority ("low"|"medium"|"high"|"urgent").
6. "update_notifications": change notification settings (e.g. "add a 5 minute meeting reminder", "set evening check-in to 7:30pm").
   Fields: notification_patch (subset of: enabled, meeting_reminders, meeting_minutes_before (int[]), meeting_context_on_first, morning_digest, morning_time ("HH:MM"), morning_weekdays_only, midday_nudge, midday_time ("HH:MM"), evening_checkin, evening_time ("HH:MM"), quiet_start ("HH:MM"), quiet_end ("HH:MM")).
7. "get_brief": user asks what they need to do today / their schedule / focus.
8. "get_personal": user asks for personal tasks or personal lists.
9. "get_reminders": user asks what reminders are set.
10. "get_context": user asks what they promised someone, what was decided, or context on a person/project/meeting. Fields: query.
11. "search": user asks about a specific list or item (e.g. "show me the medicines I need to buy"). Fields: query.
12. "reply": if unclear, reply briefly asking to clarify. Fields: reply.

Rules:
- Resolve relative dates ("today", "tomorrow", "within 3 days", "in 30 minutes", "at 6pm") using the current local date/time above.
- If the user says "add X to my medicine list" and an existing P-xxx or T-xxx matches, ALWAYS use "update_list" with that target_id instead of creating a duplicate!
- Infer priority sensibly: ASAP/today urgent -> "urgent" or "high"; tomorrow/within 2-3 days -> "high" or "medium"; low-stakes/whenever -> "low".
- Never use em-dashes in any text.

Workspace context:
${contextLines}`;

  const parts: Record<string, unknown>[] = [{ text: systemPrompt }];
  if (audio) {
    parts.push({ inline_data: { mime_type: audio.mimeType, data: audio.base64 } });
    parts.push({ text: text ? `User caption: ${text}` : "Listen to the voice note and return the JSON action." });
  } else {
    parts.push({ text: `User message: ${text}` });
  }

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.1,
          maxOutputTokens: 600,
        },
      }),
    },
  );
  if (!res.ok) return null;
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
  };
  const raw = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ParsedIntent;
  } catch {
    return null;
  }
}

export async function formatTodayBriefHtml(ws: Db, tz: string, heading = "Today's Focus"): Promise<string> {
  const { settings } = await loadSettings(ws);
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
        t.due_date?.slice(0, 10) === b.today ||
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

async function formatPersonalHtml(ws: Db): Promise<string> {
  const { settings } = await loadSettings(ws);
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
        t.due_date ? `due ${t.due_date.slice(0, 10)}` : "",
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

async function formatContextHtml(ws: Db, query: string): Promise<string> {
  const { settings } = await loadSettings(ws);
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
      if (m.summary) lines.push(`  ${escHtml(m.summary.slice(0, 220))}`);
      for (const dec of m.decisions.slice(0, 2)) lines.push(`  Decision: ${escHtml(dec)}`);
    }
  }
  if (ctx.personal_notes.length) {
    lines.push("\n<b>Personal lists</b>");
    for (const n of ctx.personal_notes.slice(0, 3)) {
      lines.push(`• <b>${escHtml(n.title)}</b> <code>${n.id}</code>`);
      for (const it of parseChecklist(n.body).slice(0, 8)) {
        lines.push(`  ${it.checked ? "☑" : "☐"} ${escHtml(it.text)}`);
      }
    }
  }
  if (lines.length === 1) lines.push("\nNo matching tasks, meetings, or lists found.");
  return lines.join("\n");
}

async function formatSearchHtml(ws: Db, query: string): Promise<string> {
  const { settings } = await loadSettings(ws);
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
  if (lines.length === 1) return formatContextHtml(ws, query);
  return lines.join("\n");
}

async function executeIntent(
  ws: Db,
  tz: string,
  intent: ParsedIntent,
): Promise<{ html: string; buttons?: InlineButton[][] }> {
  const { settings } = await loadSettings(ws);
  switch (intent.action) {
    case "add_task": {
      const title = (intent.title ?? "").trim();
      if (!title) return { html: "Could not tell what task to add. Try again with a short title." };
      const task = await addTask(
        ws,
        {
          title,
          scope: intent.scope ?? "personal",
          priority: intent.priority ?? "",
          due_date: intent.due_date ?? null,
          planned_date: intent.planned_date ?? null,
          repeat_rule: intent.repeat_rule ?? "",
          notes: intent.notes ?? "",
          ...(intent.checklist_items?.length ? { checklist_items: intent.checklist_items } : {}),
        },
        "bot",
      );
      let remLine = "";
      if (intent.remind_at) {
        try {
          const rem = await addReminder(ws, tz, {
            title,
            remind_at: intent.remind_at,
            task_id: task.id,
            repeat_rule: intent.repeat_rule ?? "",
          });
          remLine = `\nReminder set for <b>${escHtml(formatLocalTime(rem.remind_at, tz))}</b> (<code>${rem.id}</code>).`;
        } catch {
          // Ignore malformed optional reminder time while keeping the task.
        }
      }
      const meta = [
        task.scope === "personal" ? "Personal" : "Work",
        task.priority || "auto",
        task.due_date ? `due ${task.due_date.slice(0, 10)}` : "",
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
      const title = (intent.title ?? "").trim();
      if (!title || !intent.remind_at) return { html: "Please include what to remind you about and when." };
      const rem = await addReminder(ws, tz, {
        title,
        remind_at: intent.remind_at,
        notes: intent.notes ?? "",
        task_id: intent.target_id,
        repeat_rule: intent.repeat_rule ?? "",
      });
      return {
        html: `Reminder set: <b>${escHtml(rem.title)}</b>\nAt <b>${escHtml(formatLocalTime(rem.remind_at, tz))}</b> <code>${rem.id}</code>`,
      };
    }
    case "update_list": {
      const tid = (intent.target_id ?? "").toUpperCase();
      if (/^P-\d+$/.test(tid)) {
        const updated = await editPersonalNote(ws, tid, {
          ...(intent.checklist_items?.length ? { add_items: intent.checklist_items } : {}),
          ...(intent.toggle_items?.length ? { toggle_items: intent.toggle_items } : {}),
          ...(intent.notes ? { append_body: intent.notes } : {}),
        });
        const items = parseChecklist(updated.body)
          .map((i) => `${i.checked ? "☑" : "☐"} ${escHtml(i.text)}`)
          .join("\n");
        return {
          html: `Updated <b>${escHtml(updated.title)}</b> <code>${updated.id}</code> (${updated.checklist.done}/${updated.checklist.total})\n${items}`,
        };
      }
      if (/^T-\d+$/.test(tid)) {
        const row = await ws.one("SELECT revision FROM tasks WHERE id = ?", [tid]);
        if (!row) return { html: `Task ${tid} was not found.` };
        const updated = await editTask(
          ws,
          tid,
          {
            revision: Number(row.revision) || 1,
            ...(intent.checklist_items?.length ? { add_checklist_items: intent.checklist_items } : {}),
            ...(intent.toggle_items?.length ? { toggle_checklist_items: intent.toggle_items } : {}),
            ...(intent.notes ? { append_notes: intent.notes } : {}),
          },
          "bot",
        );
        return {
          html: `Updated <b>${escHtml(updated.title)}</b> <code>${updated.id}</code> (${updated.checklist.done}/${updated.checklist.total})`,
        };
      }
      const created = await addPersonalNote(ws, {
        title: (intent.title ?? "Personal list").trim(),
        body: intent.notes ?? "",
        items: intent.checklist_items ?? [],
        pinned: true,
      });
      return {
        html: `Created list <b>${escHtml(created.title)}</b> <code>${created.id}</code> (${created.checklist.total} items)`,
      };
    }
    case "complete_task": {
      const tid = (intent.target_id ?? "").toUpperCase();
      if (!/^T-\d+$/.test(tid)) return { html: "Tell me which task ID (for example T-064) to mark done." };
      const row = await ws.one("SELECT revision FROM tasks WHERE id = ?", [tid]);
      if (!row) return { html: `Task ${tid} was not found.` };
      const done = await setStatus(ws, tid, Number(row.revision) || 1, "complete", "bot", undefined, tz);
      return { html: `Done: <b>${escHtml(done.title)}</b> <code>${done.id}</code>` };
    }
    case "reschedule_today": {
      const toDate = intent.to_date ?? new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      const res = await bulkReschedule(
        ws,
        settings,
        { to_date: toDate, max_priority: intent.max_priority ?? "medium" },
        "bot",
      );
      return { html: `Moved <b>${res.count}</b> task${res.count === 1 ? "" : "s"} to <b>${escHtml(res.to_date)}</b>.` };
    }
    case "update_notifications": {
      if (!intent.notification_patch || !Object.keys(intent.notification_patch).length) {
        return { html: "Tell me which notification setting you want to change." };
      }
      const updated = await updateNotificationSettings(ws, intent.notification_patch);
      return {
        html:
          `Updated notification settings.\n` +
          `Meetings: ${updated.meeting_reminders ? updated.meeting_minutes_before.map((m) => `${m}m`).join(", ") : "off"}\n` +
          `Morning: ${updated.morning_digest ? updated.morning_time : "off"} · Evening: ${updated.evening_checkin ? updated.evening_time : "off"}`,
      };
    }
    case "get_brief":
      return { html: await formatTodayBriefHtml(ws, tz) };
    case "get_personal":
      return { html: await formatPersonalHtml(ws) };
    case "get_reminders":
      return { html: await formatRemindersHtml(ws, tz) };
    case "get_context":
      return { html: await formatContextHtml(ws, intent.query ?? "") };
    case "search":
      return { html: await formatSearchHtml(ws, intent.query ?? "") };
    default:
      return { html: escHtml(intent.reply || "Got it. Try /today, /personal, /reminders, or send a voice note.") };
  }
}

async function handleCallback(env: Env, cb: Record<string, unknown>): Promise<void> {
  const cbId = String(cb.id ?? "");
  const data = String(cb.data ?? "");
  const msg = cb.message as Record<string, unknown> | undefined;
  const chatId = String((msg?.chat as Record<string, unknown> | undefined)?.id ?? "");
  const messageId = msg?.message_id;
  if (!chatId || !data) return;

  const found = await userForChat(env, chatId);
  if (!found) {
    await tgCall(env, "answerCallbackQuery", { callback_query_id: cbId, text: "Account not linked." });
    return;
  }
  const { ws } = found;
  const { settings } = await loadSettings(ws);
  const tz = settings.user.timezone;

  try {
    let answerText = "Updated";
    if (data.startsWith("rem:done:")) {
      const rid = data.slice("rem:done:".length);
      const rem = await completeReminder(ws, rid, tz);
      if (rem.task_id) {
        const tRow = await ws.one("SELECT revision, status FROM tasks WHERE id = ?", [rem.task_id]);
        if (tRow && !["completed", "cancelled"].includes(str(tRow.status))) {
          await setStatus(ws, rem.task_id, Number(tRow.revision) || 1, "complete", "bot", undefined, tz).catch(
            () => undefined,
          );
        }
      }
      answerText = rem.repeat_rule ? `Done! Next: ${formatLocalTime(rem.remind_at, tz)}` : "Marked done";
    } else if (data.startsWith("rem:snooze:")) {
      const [, , rid, minsStr] = data.split(":");
      if (rid) {
        const rem = await snoozeReminder(ws, rid, tz, { minutes: Number(minsStr) || 15 });
        answerText = `Snoozed to ${formatLocalTime(rem.remind_at, tz)}`;
      }
    } else if (data.startsWith("rem:tomorrow:")) {
      const rid = data.slice("rem:tomorrow:".length);
      const tomorrow = localParts(Date.now() + 86_400_000, tz).day;
      const rem = await snoozeReminder(ws, rid, tz, {
        remind_at: localDateTimeToUtcIso(`${tomorrow} 09:00`, tz),
      });
      answerText = `Moved to ${formatLocalTime(rem.remind_at, tz)}`;
    } else if (data.startsWith("task:done:")) {
      const tid = data.slice("task:done:".length);
      const tRow = await ws.one("SELECT revision FROM tasks WHERE id = ?", [tid]);
      if (tRow) {
        await setStatus(ws, tid, Number(tRow.revision) || 1, "complete", "bot", undefined, tz);
        answerText = `${tid} marked done`;
      }
    } else if (data === "eod:rollover") {
      const tomorrow = localParts(Date.now() + 86_400_000, tz).day;
      const res = await bulkReschedule(ws, settings, { to_date: tomorrow, max_priority: "medium" }, "bot");
      answerText = `Moved ${res.count} task${res.count === 1 ? "" : "s"} to tomorrow`;
    }

    await tgCall(env, "answerCallbackQuery", { callback_query_id: cbId, text: answerText });
    if (messageId) {
      await tgCall(env, "editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [] },
      }).catch(() => undefined);
    }
    await sendTelegram(env, chatId, `✓ ${escHtml(answerText)}`);
  } catch (err) {
    await tgCall(env, "answerCallbackQuery", {
      callback_query_id: cbId,
      text: err instanceof Error ? err.message.slice(0, 160) : "Action failed",
      show_alert: true,
    }).catch(() => undefined);
  }
}

export async function handleTelegramWebhook(req: Request, env: Env): Promise<Response> {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET?.trim();
  const givenSecret = req.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (!expectedSecret || givenSecret !== expectedSecret) {
    return json({ error: "forbidden" }, 403);
  }

  let update: Record<string, unknown>;
  try {
    update = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ ok: true });
  }

  if (update.callback_query && typeof update.callback_query === "object") {
    await handleCallback(env, update.callback_query as Record<string, unknown>);
    return json({ ok: true });
  }

  const message = update.message as Record<string, unknown> | undefined;
  if (!message) return json({ ok: true });
  const chat = message.chat as Record<string, unknown> | undefined;
  const from = message.from as Record<string, unknown> | undefined;
  const chatId = String(chat?.id ?? "");
  if (!chatId) return json({ ok: true });

  const text = String(message.text ?? message.caption ?? "").trim();
  const voice = (message.voice ?? message.audio) as Record<string, unknown> | undefined;

  const found = await userForChat(env, chatId);
  if (!found) {
    if (text.startsWith("/start")) {
      await sendTelegram(
        env,
        chatId,
        `Your Telegram chat ID is <code>${escHtml(chatId)}</code>.\nPaste it in Work Briefing Settings -> Notifications to link your account.`,
      );
    }
    return json({ ok: true });
  }

  const { ws } = found;
  const { settings } = await loadSettings(ws);
  const tz = settings.user.timezone;

  try {
    if (text === "/start" || text === "/help") {
      await sendTelegram(
        env,
        chatId,
        [
          `<b>Work Briefing Bot</b> (connected for ${escHtml(String(from?.first_name ?? "you"))})`,
          "",
          "Send any message or voice note naturally, for example:",
          "• <i>Remind me at 6pm to buy Napa and Vitamin D</i>",
          "• <i>Add eye drops to my medicine list</i>",
          "• <i>What medicines do I need to buy?</i>",
          "• <i>What did I promise Yamin?</i>",
          "",
          "Quick commands: /today · /personal · /reminders · /done T-064 · /context &lt;topic&gt;",
        ].join("\n"),
      );
      return json({ ok: true });
    }
    if (text === "/today") {
      await sendTelegram(env, chatId, await formatTodayBriefHtml(ws, tz));
      return json({ ok: true });
    }
    if (text === "/personal") {
      await sendTelegram(env, chatId, await formatPersonalHtml(ws));
      return json({ ok: true });
    }
    if (text === "/reminders") {
      await sendTelegram(env, chatId, await formatRemindersHtml(ws, tz));
      return json({ ok: true });
    }
    if (text.startsWith("/done ")) {
      const tid = text.slice(6).trim().toUpperCase();
      const res = await executeIntent(ws, tz, { action: "complete_task", target_id: tid });
      await sendTelegram(env, chatId, res.html);
      return json({ ok: true });
    }
    if (text.startsWith("/context ")) {
      const q = text.slice(9).trim();
      await sendTelegram(env, chatId, await formatContextHtml(ws, q));
      return json({ ok: true });
    }

    let audio: { base64: string; mimeType: string } | null = null;
    if (voice?.file_id) {
      audio = await downloadTelegramAudio(env, String(voice.file_id));
      if (!audio) {
        await sendTelegram(env, chatId, "Could not download that voice note (max 8 MB).");
        return json({ ok: true });
      }
    }

    const intent = await parseWithGemini(env, ws, tz, text, audio);
    if (!intent) {
      if (text) {
        // Fallback when Gemini is unavailable: add as a personal task.
        const task = await addTask(ws, { title: text.slice(0, 280), scope: "personal" }, "bot");
        await sendTelegram(env, chatId, `Saved personal task: <b>${escHtml(task.title)}</b> <code>${task.id}</code>`);
      } else {
        await sendTelegram(env, chatId, "Voice parsing is temporarily unavailable. Please try again.");
      }
      return json({ ok: true });
    }

    const out = await executeIntent(ws, tz, intent);
    await sendTelegram(env, chatId, out.html, out.buttons);
  } catch (err) {
    console.error("telegram webhook error", err instanceof Error ? err.message : "unknown");
    await sendTelegram(
      env,
      chatId,
      `Could not complete that: ${escHtml(err instanceof Error ? err.message : "unexpected error")}`,
    ).catch(() => undefined);
  }

  return json({ ok: true });
}
