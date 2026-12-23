// /mcp: a stateless MCP server (Streamable HTTP, JSON responses) over the workspace handlers.
// Authorization: Bearer <bot key>. Keys never travel in the URL.
import { parseChecklist } from "../../shared/checklist.ts";
import type { PersonalNoteView } from "../../shared/types.ts";
import { getContext, searchMeetings } from "./context.ts";
import { bearer, HttpError, json } from "./http.ts";
import { callMoneyTool, MONEY_MCP_INSTRUCTIONS, MONEY_TOOL_NAMES, MONEY_TOOLS } from "./money_mcp.ts";
import { addPersonalNote, deletePersonalNote, editPersonalNote, listPersonalNotes } from "./personal_notes.ts";
import { dueDay } from "./ranking.ts";
import {
  addReminder,
  completeReminder,
  deleteReminder,
  listReminders,
  snoozeReminder,
  updateNotificationSettings,
} from "./reminders.ts";
import { getRun, latestRuns, requestRun } from "./runs.ts";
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
  type TaskView,
} from "./tasks.ts";
import { type User, userByKey, workspace } from "./users.ts";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const DATE = { type: ["string", "null"], description: "YYYY-MM-DD, or null to clear" };
const PRIORITY = {
  type: ["string", "null"],
  enum: ["urgent", "high", "medium", "low", "", null],
  description: "App-local priority (independent of Jira): urgent, high, medium, low, or empty/null for auto.",
};
const SCOPE = {
  type: "string",
  enum: ["work", "personal"],
  description: "Use 'personal' for errands, shopping, medicines, family, bills, or reminders; 'work' for work tasks.",
};
const REPEAT = {
  type: ["string", "null"],
  enum: ["daily", "weekdays", "weekly", "monthly", "", null],
  description: "Optional recurrence rule. Completing a recurring task advances its dates and resets its checklist.",
};
const TOGGLE_ITEMS = {
  type: "array",
  description: "Checklist items to check/uncheck by 0-based index or text match.",
  items: {
    type: "object",
    properties: {
      item: { type: ["integer", "string"], description: "0-based checklist index or item text substring." },
      checked: { type: "boolean", description: "True to check, false to uncheck. Omit to toggle." },
    },
    required: ["item"],
  },
};

const MCP_INSTRUCTIONS = [
  "You are connected to the user's Work & Personal Briefing workspace (tasks, checklists, personal lists/notes, calendar, and meeting memory).",
  "1. Work vs Personal: Set scope='personal' for personal errands, shopping, medicines, family check-ins, bills, or reminders. Use scope='work' for job tasks.",
  "2. Priorities & Dates: Infer priority and dates from casual phrasing. Urgent/ASAP/today cutoffs -> priority='urgent' or 'high' with due_date/planned_date set. Within 2-3 days -> 'high' or 'medium' with due_date. Whenever/low-stakes -> 'low'. Urgent/high personal items automatically show up in Focus.",
  "3. Lists & Checklists: Before creating a new list or errand (e.g. 'add Vitamin D to my medicine list'), search existing tasks (search_tasks) and personal notes (list_personal_notes). Append to an existing match using edit_task(add_checklist_items/append_notes) or edit_personal_note(add_items/append_body) instead of creating duplicates. Use personal tasks for dated errands and personal notes (save_personal_note) for ongoing reference lists.",
  "4. Context & Memory: Whenever the user asks what they promised someone, what was decided in a meeting, what is going on with a person/project/topic, or wants context before a call, call get_context or search_meetings automatically.",
  "5. Reminders & Notifications: Use add_reminder for timed Telegram pings (e.g. 'remind me at 6pm to buy medicines'), and use get_notification_settings / update_notification_settings when the user asks to change meeting reminder offsets (e.g. [10, 5, 1]) or digest times. Meetings always notify even during quiet hours.",
  "6. Concurrency: Read a task's revision before editing/completing it; a 409 conflict returns the latest values.",
  MONEY_MCP_INSTRUCTIONS,
].join(" ");

const TOOLS = [
  {
    name: "get_brief",
    description:
      "Today's brief with a curated focus digest (urgent/high work & personal items, today's meetings, follow-up PRs, waiting items, pinned personal lists), plus all open tasks by tier. closed_today counts completions and cancellations in the last 24 hours.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["all", "work", "personal"],
          description: "Filter tasks by scope (default 'all').",
        },
      },
    },
  },
  {
    name: "search_tasks",
    description:
      "Find work or personal tasks across the whole history by words or ID (small typos match). Returns notes and checklist items directly. Filter by scope, priority, project, status, or activity dates.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words or a task ID. Optional." },
        status: { type: "string", enum: ["active", "closed", "all"] },
        scope: { type: "string", enum: ["all", "work", "personal"] },
        priority: { type: "string", enum: ["all", "urgent", "high", "medium", "low", "auto"] },
        project: { type: "string", description: "Exact project name or shorthand (optional)." },
        since: { type: "string", description: "Last activity on or after this date (YYYY-MM-DD) or ISO time." },
        until: { type: "string", description: "Last activity before this date or ISO time." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Results per page, 50 by default." },
        cursor: { type: "string", description: "next_cursor from the previous page." },
      },
    },
  },
  {
    name: "get_task",
    description: "One task with its full notes, checklist items, evidence, and edit history. Returns its revision.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "add_task",
    description:
      "Add a work or personal task. Supports priority, due/planned dates, recurrence, notes, and checklist_items. Send op_id to make retries safe.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        scope: SCOPE,
        planned_date: DATE,
        due_date: DATE,
        priority: PRIORITY,
        repeat_rule: REPEAT,
        notes: { type: "string" },
        checklist_items: {
          type: "array",
          items: { type: "string" },
          description: "Optional checklist items to store as checkboxes inside the task.",
        },
        project: { type: "string" },
        op_id: { type: "string" },
      },
      required: ["title"],
    },
  },
  {
    name: "edit_task",
    description:
      "Update a task (never alters Jira). Supports checklist-safe operations (append_notes, add_checklist_items, toggle_checklist_items) without overwriting existing notes. Needs the revision you last read.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        revision: { type: "integer" },
        title: { type: "string" },
        scope: SCOPE,
        planned_date: DATE,
        due_date: DATE,
        priority: PRIORITY,
        repeat_rule: REPEAT,
        notes: { type: "string", description: "Replaces the entire notes field." },
        append_notes: { type: "string", description: "Appends text safely to the end of notes." },
        add_checklist_items: {
          type: "array",
          items: { type: "string" },
          description: "Appends new unchecked checklist items without duplicating existing ones.",
        },
        toggle_checklist_items: TOGGLE_ITEMS,
        project: { type: "string" },
      },
      required: ["id", "revision"],
    },
  },
  ...(["complete", "drop", "reopen"] as const).map((action) => ({
    name: `${action}_task`,
    description:
      action === "complete"
        ? "Complete a task (if repeat_rule is set, advances to the next occurrence and resets its checklist). Needs revision."
        : `${action[0]?.toUpperCase()}${action.slice(1)} a task. Needs the revision you last read.`,
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, revision: { type: "integer" }, outcome: { type: "string" } },
      required: ["id", "revision"],
    },
  })),
  {
    name: "bulk_reschedule",
    description:
      "Move unfinished tasks to another date (for example, end-of-day rollover to tomorrow). Pass explicit ids OR filter by scope and max_priority (defaults to today/now tasks up to medium priority without earlier deadlines).",
    inputSchema: {
      type: "object",
      properties: {
        to_date: { type: "string", description: "Target YYYY-MM-DD date." },
        ids: { type: "array", items: { type: "string" }, description: "Optional explicit task IDs to move." },
        scope: { type: "string", enum: ["all", "work", "personal"] },
        max_priority: {
          type: "string",
          enum: ["low", "medium", "high", "urgent"],
          description: "Highest priority to include when moving by filter (default 'medium').",
        },
        include_due: {
          type: "boolean",
          description: "Include tasks whose due_date is earlier than to_date (default false).",
        },
      },
      required: ["to_date"],
    },
  },
  {
    name: "dismiss_note",
    description:
      "Mark an info, announcement or learning note (IDs I-, F-, L-), or a promise from someone else (W-) completed.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "reopen_note",
    description: "Reopen a previously completed waiting/info/announcement/learning note (IDs I-, F-, L-, W-).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "list_personal_notes",
    description:
      "List or search standalone personal notes and ongoing lists (IDs P-001, ...), such as shopping lists, regular medicines, or reminders.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional search text across title and body." },
        pinned_only: { type: "boolean", description: "Only return pinned lists/notes." },
      },
    },
  },
  {
    name: "save_personal_note",
    description:
      "Create a new standalone personal note or ongoing list (returns ID P-xxx). Use items for checklist entries and pinned=true for lists you revisit often.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        items: { type: "array", items: { type: "string" }, description: "Optional checklist items." },
        pinned: { type: "boolean" },
      },
      required: ["title"],
    },
  },
  {
    name: "edit_personal_note",
    description:
      "Update a personal note/list (P-xxx). Supports safe additive updates via append_body, add_items, and toggle_items.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        revision: { type: "integer", description: "Optional optimistic concurrency check." },
        title: { type: "string" },
        body: { type: "string", description: "Replaces the whole body." },
        append_body: { type: "string", description: "Appends text safely." },
        add_items: { type: "array", items: { type: "string" }, description: "Appends unchecked checklist items." },
        toggle_items: TOGGLE_ITEMS,
        pinned: { type: "boolean" },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_personal_note",
    description: "Delete a standalone personal note or list (ID P-xxx).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "get_context",
    description:
      "Cross-source context and memory lookup for any person, project, meeting, or topic. Returns open & recently closed tasks (including what the user promised whom), waiting-on-others items, past meeting summaries/decisions/commitments, FYI notes, personal notes, and upcoming meetings.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Person name, project name/shorthand, meeting title, or topic (e.g. 'Alex', 'Platform standup', 'Q3 pricing').",
        },
        include_closed: { type: "boolean", description: "Include tasks closed in the last 30 days (default true)." },
      },
      required: ["query"],
    },
  },
  {
    name: "search_meetings",
    description:
      "Search past meeting transcripts and extracted memory (summaries, key decisions, your action items/promises with verbatim quotes, waiting-on-others, and open questions).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional search terms (person, project, meeting title, or topic)." },
        since: { type: "string", description: "Optional YYYY-MM-DD lower bound on meeting date." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max meetings to return (default 15)." },
      },
    },
  },
  {
    name: "list_reminders",
    description: "List upcoming timed Telegram reminders (IDs R-001, ...).",
    inputSchema: {
      type: "object",
      properties: {
        include_done: { type: "boolean", description: "Include completed reminders (default false)." },
      },
    },
  },
  {
    name: "add_reminder",
    description:
      "Schedule a timed Telegram reminder (exact to the minute, always fires even during quiet hours). Pass remind_at as 'YYYY-MM-DD HH:MM' in the user's local timezone or an ISO timestamp.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        remind_at: { type: "string", description: "Local 'YYYY-MM-DD HH:MM' or ISO timestamp with timezone." },
        notes: { type: "string" },
        task_id: { type: "string", description: "Optional task ID (e.g. T-064) to link." },
        repeat_rule: REPEAT,
      },
      required: ["title", "remind_at"],
    },
  },
  {
    name: "snooze_reminder",
    description: "Snooze a reminder by a number of minutes or move it to a new remind_at time.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        minutes: { type: "integer", minimum: 1, maximum: 10080 },
        remind_at: { type: "string", description: "Optional explicit 'YYYY-MM-DD HH:MM' local time." },
      },
      required: ["id"],
    },
  },
  {
    name: "complete_reminder",
    description: "Mark a reminder done (or advance it to the next occurrence if repeat_rule is set).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "delete_reminder",
    description: "Delete a timed reminder (ID R-xxx).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "get_notification_settings",
    description:
      "Read current Telegram notification settings (meeting reminder offsets in minutes, morning/midday/evening times, quiet hours).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "update_notification_settings",
    description:
      "Update Telegram notification settings. Omitted fields are kept. Example: { meeting_minutes_before: [10, 5, 1], evening_time: '19:30' }.",
    inputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        meeting_reminders: { type: "boolean" },
        meeting_minutes_before: {
          type: "array",
          items: { type: "integer", minimum: 1, maximum: 180 },
          description:
            "Minutes before meetings to alert (e.g. [10, 5, 1]). Meetings always notify even during quiet hours.",
        },
        meeting_context_on_first: { type: "boolean" },
        calendar_change_alerts: {
          type: "boolean",
          description: "Notify immediately when a meeting is rescheduled, cancelled, or newly added today.",
        },
        morning_digest: { type: "boolean" },
        morning_time: { type: "string", description: "24-hour HH:MM local time (e.g. '09:00')." },
        morning_weekdays_only: { type: "boolean" },
        midday_nudge: { type: "boolean" },
        midday_time: { type: "string", description: "24-hour HH:MM local time (e.g. '14:00')." },
        midday_weekdays_only: { type: "boolean" },
        evening_checkin: { type: "boolean" },
        evening_time: { type: "string", description: "24-hour HH:MM local time (e.g. '19:00')." },
        evening_weekdays_only: { type: "boolean" },
        quiet_start: { type: "string", description: "24-hour HH:MM (e.g. '22:30')." },
        quiet_end: { type: "string", description: "24-hour HH:MM (e.g. '08:00')." },
        telegram_auto_ai: {
          type: "boolean",
          description: "Auto-parse plain Telegram messages using your assigned Interactive AI preset.",
        },
        money_bill_alerts: { type: "boolean", description: "Enable bill soft & hard deadline alerts." },
        money_pace_alerts: { type: "boolean", description: "Enable spending pace & savings-risk warnings." },
        money_budget_alerts: { type: "boolean", description: "Enable category 80%/100% budget alerts." },
        money_weekly_digest: { type: "boolean", description: "Enable weekly money reflection & month-end rollover." },
        money_weekly_day: {
          type: "integer",
          minimum: 0,
          maximum: 6,
          description: "Weekday for weekly reflection (0=Sun..6=Sat).",
        },
        money_post_log_pulse: {
          type: "boolean",
          description: "Include one-line Safe-to-Spend pulse after logging expenses.",
        },
      },
    },
  },
  {
    name: "request_refresh",
    description:
      "Start a refresh, or return the one already running. backfill_days reads further back first (0 to 90).",
    inputSchema: { type: "object", properties: { backfill_days: { type: "integer", minimum: 0, maximum: 90 } } },
  },
  {
    name: "get_refresh_status",
    description: "The state of a refresh run, or of the latest one.",
    inputSchema: { type: "object", properties: { run_id: { type: "string" } } },
  },
];

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

function compact(t: TaskView) {
  const items =
    t.checklist.total > 0
      ? parseChecklist(t.notes).map((i) => ({ index: i.index, done: i.checked, text: i.text }))
      : undefined;
  return {
    id: t.id,
    revision: t.revision,
    title: t.title,
    status: t.status,
    scope: t.scope,
    priority: t.priority || "auto",
    repeat_rule: t.repeat_rule || undefined,
    due_date: t.due_date,
    planned_date: t.planned_date,
    tier: t.tier,
    reason: t.reason,
    project: t.project,
    kind: t.kind,
    requester: t.requester || undefined,
    waiting_on_me: t.waiting_on_me || undefined,
    re_review: t.re_review || undefined,
    notes: t.notes || undefined,
    checklist: items ? { ...t.checklist, items } : undefined,
    link: t.link || undefined,
  };
}

function compactPersonalNote(n: PersonalNoteView) {
  const items =
    n.checklist.total > 0
      ? parseChecklist(n.body).map((i) => ({ index: i.index, done: i.checked, text: i.text }))
      : undefined;
  return {
    id: n.id,
    revision: n.revision,
    title: n.title,
    pinned: n.pinned,
    body: n.body,
    checklist: items ? { ...n.checklist, items } : undefined,
    updated_at: n.updated_at,
  };
}

async function call(env: Env, user: User, name: string, args: Record<string, unknown>): Promise<unknown> {
  const ws = workspace(env, user);
  if (MONEY_TOOL_NAMES.has(name)) {
    return callMoneyTool(ws, name, args);
  }
  const id = String(args.id ?? "").toUpperCase();
  switch (name) {
    case "get_brief": {
      const { settings } = await loadSettings(ws);
      const scopeFilter = args.scope === "work" || args.scope === "personal" ? args.scope : "all";
      const b = await brief(ws, settings, Date.now(), scopeFilter);
      const keep = (t: TaskView) => scopeFilter === "all" || t.scope === scopeFilter;
      const filteredTiers = Object.fromEntries(
        Object.entries(b.tiers).map(([k, v]) => [k, v.filter(keep)]),
      ) as typeof b.tiers;
      const allOpen = Object.values(filteredTiers).flat();
      const filteredCounts =
        scopeFilter === "all"
          ? b.counts
          : {
              open: allOpen.length,
              overdue: allOpen.filter((t) => (t.overdue ?? 0) > 0).length,
              closed_today: b.counts.closed_today,
            };
      const focusNow = [
        ...filteredTiers.now,
        ...allOpen.filter(
          (t) => t.kind === "review" && t.re_review && t.tier !== "now" && t.tier !== "later" && t.tier !== "stale",
        ),
      ];
      const focusPersonal = allOpen.filter(
        (t) =>
          t.scope === "personal" &&
          (t.priority === "urgent" ||
            t.priority === "high" ||
            (t.due_date ? dueDay(t.due_date, b.timezone) === b.today : false) ||
            t.planned_date === b.today),
      );
      const todaysMeetings = b.upcoming_meetings.filter((m) => m.day === b.today);
      const pinnedNotes = scopeFilter === "work" ? [] : b.personal_notes.filter((n) => n.pinned);
      return {
        today: b.today,
        timezone: b.timezone,
        focus: {
          now_and_followups: focusNow.map(compact),
          urgent_or_today_personal: focusPersonal.map(compact),
          todays_meetings: todaysMeetings,
          pinned_personal_notes: pinnedNotes.map(compactPersonalNote),
        },
        upcoming_meetings: b.upcoming_meetings,
        counts: filteredCounts,
        top: [...filteredTiers.now, ...filteredTiers.today].slice(0, 3).map(compact),
        tiers: Object.fromEntries(Object.entries(filteredTiers).map(([k, v]) => [k, v.map(compact)])),
        waiting_on_others: b.waiting_on_others,
        notes: b.notes,
        personal_notes: scopeFilter === "work" ? [] : b.personal_notes.map(compactPersonalNote),
      };
    }
    case "search_tasks": {
      const { settings } = await loadSettings(ws);
      const status = args.status === "closed" || args.status === "all" ? args.status : "active";
      const scope = args.scope === "work" || args.scope === "personal" ? args.scope : undefined;
      const opt = (k: string) => (typeof args[k] === "string" && args[k] ? (args[k] as string) : undefined);
      const found = await search(ws, settings, {
        q: String(args.query ?? ""),
        status,
        scope,
        priority: opt("priority"),
        project: opt("project"),
        since: opt("since"),
        until: opt("until"),
        cursor: opt("cursor"),
        limit: Math.min(Number(args.limit) || 50, 100),
      });
      return { tasks: found.tasks.map(compact), next_cursor: found.next_cursor };
    }
    case "get_task": {
      const { settings } = await loadSettings(ws);
      const d = await detail(ws, settings, id);
      return {
        ...d,
        checklist_items: parseChecklist(d.task.notes).map((i) => ({ index: i.index, done: i.checked, text: i.text })),
      };
    }
    case "add_task":
      return { task: compact(await addTask(ws, args as { title: unknown }, "bot")) };
    case "edit_task":
      return { task: compact(await editTask(ws, id, args as { revision: unknown }, "bot")) };
    case "complete_task":
    case "drop_task":
    case "reopen_task": {
      const { settings } = await loadSettings(ws);
      const action = name.replace("_task", "") as "complete" | "drop" | "reopen";
      return {
        task: compact(await setStatus(ws, id, args.revision, action, "bot", args.outcome, settings.user.timezone)),
      };
    }
    case "bulk_reschedule": {
      const { settings } = await loadSettings(ws);
      const res = await bulkReschedule(ws, settings, args as { to_date: unknown }, "bot");
      return { count: res.count, to_date: res.to_date, moved: res.moved.map(compact) };
    }
    case "dismiss_note": {
      if (!/^[FLWI]-\d{1,6}$/.test(id)) throw new HttpError(422, "invalid", "Send a note ID such as I-001.");
      await dismissNote(ws, id, "bot");
      return { ok: true, id };
    }
    case "reopen_note": {
      if (!/^[FLWI]-\d{1,6}$/.test(id)) throw new HttpError(422, "invalid", "Send a note ID such as I-001.");
      await reopenNote(ws, id, "bot");
      return { ok: true, id };
    }
    case "list_personal_notes": {
      const notes = await listPersonalNotes(ws, {
        q: typeof args.query === "string" ? args.query : "",
        pinnedOnly: args.pinned_only === true,
      });
      return { personal_notes: notes.map(compactPersonalNote) };
    }
    case "save_personal_note":
      return { note: compactPersonalNote(await addPersonalNote(ws, args as { title: unknown })) };
    case "edit_personal_note": {
      if (!/^P-\d{1,6}$/.test(id)) throw new HttpError(422, "invalid", "Send a personal note ID such as P-001.");
      return { note: compactPersonalNote(await editPersonalNote(ws, id, args)) };
    }
    case "delete_personal_note": {
      if (!/^P-\d{1,6}$/.test(id)) throw new HttpError(422, "invalid", "Send a personal note ID such as P-001.");
      await deletePersonalNote(ws, id);
      return { ok: true, id };
    }
    case "get_context": {
      const { settings } = await loadSettings(ws);
      const q = String(args.query ?? "").trim();
      if (!q) throw new HttpError(422, "invalid", "query is required.");
      const ctx = await getContext(ws, settings, { query: q, includeClosed: args.include_closed !== false });
      return {
        query: ctx.query,
        open_tasks: ctx.open_tasks.map(compact),
        recently_closed_tasks: ctx.recently_closed_tasks.map(compact),
        waiting_on_others: ctx.waiting_on_others,
        meetings: ctx.meetings,
        notes: ctx.notes,
        personal_notes: ctx.personal_notes.map(compactPersonalNote),
        upcoming_meetings: ctx.upcoming_meetings,
      };
    }
    case "search_meetings": {
      const meetings = await searchMeetings(ws, {
        q: typeof args.query === "string" ? args.query : "",
        since: typeof args.since === "string" ? args.since : "",
        limit: Math.min(Number(args.limit) || 15, 50),
      });
      return { meetings };
    }
    case "list_reminders":
      return { reminders: await listReminders(ws, { includeDone: args.include_done === true }) };
    case "add_reminder": {
      const { settings } = await loadSettings(ws);
      return {
        reminder: await addReminder(ws, settings.user.timezone, args as { title: unknown; remind_at: unknown }),
      };
    }
    case "snooze_reminder": {
      if (!/^R-\d{1,6}$/.test(id)) throw new HttpError(422, "invalid", "Send a reminder ID such as R-001.");
      const { settings } = await loadSettings(ws);
      const opts: { minutes?: number; remind_at?: string } = {};
      if (typeof args.minutes === "number") opts.minutes = args.minutes;
      if (typeof args.remind_at === "string" && args.remind_at) opts.remind_at = args.remind_at;
      return { reminder: await snoozeReminder(ws, id, settings.user.timezone, opts) };
    }
    case "complete_reminder": {
      if (!/^R-\d{1,6}$/.test(id)) throw new HttpError(422, "invalid", "Send a reminder ID such as R-001.");
      const { settings } = await loadSettings(ws);
      const { reminder } = await completeReminder(ws, id, settings.user.timezone);
      return { reminder };
    }
    case "delete_reminder": {
      if (!/^R-\d{1,6}$/.test(id)) throw new HttpError(422, "invalid", "Send a reminder ID such as R-001.");
      await deleteReminder(ws, id);
      return { ok: true, id };
    }
    case "get_notification_settings": {
      const { settings } = await loadSettings(ws);
      return { timezone: settings.user.timezone, notifications: settings.notifications };
    }
    case "update_notification_settings": {
      const updated = await updateNotificationSettings(env, user, ws, args);
      return { notifications: updated };
    }
    case "request_refresh": {
      const days = typeof args.backfill_days === "number" ? args.backfill_days : 0;
      const { run } = await requestRun(env, user, "bot", false, days);
      return { run };
    }
    case "get_refresh_status": {
      if (typeof args.run_id === "string" && /^[0-9a-f-]{36}$/.test(args.run_id))
        return { run: await getRun(ws, args.run_id) };
      return { run: (await latestRuns(ws, 1))[0] ?? null };
    }
    default:
      throw new HttpError(404, "unknown_tool", `Unknown tool ${name}.`);
  }
}

async function handle(env: Env, user: User, raw: unknown): Promise<Record<string, unknown> | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const msg = raw as Rpc;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  if (msg.id === undefined) return null; // A notification.
  if (typeof msg.method !== "string") return fail(-32600, "Invalid Request");
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return reply({
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "work-briefing", version: "1.1.0" },
        instructions: MCP_INSTRUCTIONS,
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: [...TOOLS, ...MONEY_TOOLS] });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const rawArgs = msg.params?.arguments ?? {};
      if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
        return fail(-32602, "params.arguments must be a JSON object.");
      }
      const args = rawArgs as Record<string, unknown>;
      try {
        const data = await call(env, user, name, args);
        return reply({
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
          isError: false,
        });
      } catch (err) {
        if (err instanceof HttpError) {
          if (err.status === 401) throw err;
          const data = { error: err.code, message: err.message, ...(err.body ?? {}) };
          return reply({ content: [{ type: "text", text: JSON.stringify(data) }], isError: true });
        }
        throw err;
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

// A tool can fail after a sibling already finished. Keep that sibling's reply
// instead of making the client retry the whole batch.
async function handleBatchItem(env: Env, user: User, raw: unknown) {
  try {
    return await handle(env, user, raw);
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) throw err;
    const id = (raw as Rpc | null)?.id;
    if (id === undefined) return null;
    return { jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } };
  }
}

const MAX_MCP_BODY = 256_000;
const MAX_MCP_BATCH = 20;

export async function handleMcp(req: Request, env: Env): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const key = bearer(req);
  const user = await userByKey(env, "bot", key);
  if (!user) {
    return json({ error: "bad_key", message: "Send Authorization: Bearer <bot key>." }, 401, {
      "WWW-Authenticate": 'Bearer realm="work-briefing"',
    });
  }
  const text = await req.text();
  if (text.length > MAX_MCP_BODY) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large" } }, 413);
  }
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  if (Array.isArray(msg)) {
    if (!msg.length || msg.length > MAX_MCP_BATCH) {
      return json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: `Batch must contain 1 to ${MAX_MCP_BATCH} requests.` },
        },
        400,
      );
    }
    const out = (await Promise.all(msg.map((m) => handleBatchItem(env, user, m)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202 });
  }
  const out = await handle(env, user, msg);
  return out ? json(out) : new Response(null, { status: 202 });
}
