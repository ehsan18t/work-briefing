// Types shared by the website and the Worker: tasks, the brief, runs and settings.
import type schema from "../schema/settings.json";

type Defaults = (typeof schema)["defaults"];

export type ProjectConfig = {
  name: string;
  shorthand: string;
  keywords: string[];
  chat_spaces: string[];
  github_repos: string[];
  jira_site: string;
  jira_email: string;
  jira_project_keys: string[];
  jira_handed_off_statuses: string[];
};

/** The settings document. Lists that default to empty get their item types here. */
export type Settings = Omit<Defaults, "projects" | "github" | "chat"> & {
  projects: ProjectConfig[];
  github: Omit<Defaults["github"], "repos"> & { repos: { repo: string; project: string }[] };
  chat: Omit<Defaults["chat"], "channels" | "user_name_overrides"> & {
    channels: Record<"work" | "general" | "announcement" | "info" | "learning", string[]>;
    user_name_overrides: Record<string, string>;
  };
};

export const TIER_NAMES = ["now", "today", "week", "stale", "handed_off", "later"] as const;
export type Tier = (typeof TIER_NAMES)[number];

export const PRIORITY_LEVELS = ["urgent", "high", "medium", "low"] as const;
export type Priority = (typeof PRIORITY_LEVELS)[number] | "";

export const TASK_SCOPES = ["work", "personal"] as const;
export type TaskScope = (typeof TASK_SCOPES)[number];

export const REPEAT_RULES = ["daily", "weekdays", "weekly", "monthly"] as const;
export type RepeatRule = (typeof REPEAT_RULES)[number] | "";

export type TaskView = {
  id: string;
  revision: number;
  title: string;
  project: string;
  scope: TaskScope;
  repeat_rule: RepeatRule;
  kind: string;
  origin: string;
  status: string;
  due_date: string | null;
  planned_date: string | null;
  notes: string;
  checklist: { done: number; total: number };
  link: string;
  requester: string;
  waiting_on_me: string;
  source_id: string | null;
  personal_title: boolean;
  priority: Priority;
  user_priority: boolean;
  source_priority: string;
  source_status: string;
  flags: string[];
  re_review: boolean;
  closed_by: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  tier?: Tier;
  reason?: string;
  overdue?: number;
};

/** Omitted fields are kept; null clears a date; "" clears priority or repeat_rule. */
export type TaskPatch = {
  revision: number;
  title?: string;
  planned_date?: string | null;
  due_date?: string | null;
  notes?: string;
  append_notes?: string;
  add_checklist_items?: string[];
  toggle_checklist_items?: { item: number | string; checked?: boolean }[];
  project?: string;
  scope?: TaskScope;
  repeat_rule?: RepeatRule;
  priority?: Priority;
};

export type ReminderView = {
  id: string;
  title: string;
  notes: string;
  task_id: string | null;
  remind_at: string;
  repeat_rule: RepeatRule;
  sent_at: string | null;
  done_at: string | null;
  created_at: string;
  updated_at: string;
};

export type TelegramConnection = {
  connected: boolean;
  chat_id: string;
  username: string;
  first_name: string;
  linked_at: string;
  bot_configured: boolean;
};

export type PersonalNoteView = {
  id: string;
  title: string;
  body: string;
  pinned: boolean;
  revision: number;
  checklist: { done: number; total: number };
  created_at: string;
  updated_at: string;
};

export type MeetingMemory = {
  file_id: string;
  title: string;
  date: string;
  summary: string;
  decisions: string[];
  my_action_items: { task: string; requester: string; due: string; quote: string }[];
  waiting_on_others: { owner: string; item: string; due: string }[];
  open_questions: string[];
  link: string;
};

export type ContextBundle = {
  query: string;
  open_tasks: TaskView[];
  recently_closed_tasks: TaskView[];
  waiting_on_others: { id: string; title: string; who: string; due: string | null; link: string }[];
  meetings: MeetingMemory[];
  notes: NoteView[];
  personal_notes: PersonalNoteView[];
  upcoming_meetings: UpcomingMeeting[];
};

export type UpcomingMeeting = {
  id: string;
  title: string;
  start: string;
  end: string;
  day: string;
  all_day: boolean;
  rsvp: string;
  organizer: string;
  link: string;
  meet_link: string;
  has_call: boolean;
  location: string;
};

export type Brief = {
  today: string;
  timezone: string;
  upcoming_meetings: UpcomingMeeting[];
  top: TaskView[];
  tiers: Record<Tier, TaskView[]>;
  counts: { open: number; overdue: number; closed_today: number };
  waiting_on_others: { id: string; title: string; who: string; due: string | null; link: string }[];
  /** Kept as knowledge, not tasks. Info stays until dismissed; the others for ranking.fyi_days. */
  notes: Record<NoteType, NoteView[]>;
  /** Completed waiting/info/announcement/learning notes from the last 30 days (reopenable). */
  closed_notes: ClosedNoteView[];
  /** Standalone personal notes and ongoing lists (pinned first). */
  personal_notes: PersonalNoteView[];
  /** Upcoming and active timed reminders. */
  reminders: ReminderView[];
};

export const NOTE_TYPES = ["info", "announcement", "learning"] as const;
export type NoteType = (typeof NOTE_TYPES)[number];
export type NoteView = { id: string; type: NoteType; title: string; link: string; first_seen: string };
export type ClosedNoteView = {
  id: string;
  type: NoteType | "waiting";
  title: string;
  who: string;
  due: string | null;
  link: string;
  closed_at: string;
};

export type Evidence = {
  source: string;
  type: string;
  when: string;
  title: string;
  who: string;
  excerpt: string;
  link: string;
};

export type TaskDetail = {
  task: TaskView;
  evidence: Evidence[];
  history: { at: string; actor: string; action: string; changes: Record<string, unknown> }[];
};

export type SourceState = { state: string; detail: string };

export type RunView = {
  id: string;
  trigger: string;
  state: string;
  debug: boolean;
  stage: string;
  problem: string;
  created_at: string;
  dispatched_at: string;
  claimed_at: string;
  finished_at: string;
  log_url: string;
  backfill_days: number;
  sources: Record<string, SourceState>;
  counts: Record<string, number>;
  /** The private run log: stage lines and trouble only. Only on a single run's request. */
  log?: string;
};

export type Runner = { repo: string; status: string; checked_at: string; token_expires: string; default_branch: string };

export type Me = {
  user: { email: string; name: string };
  keys: { job_key_at: string; bot_key_at: string; db_token_at: string; db_token_expires: string };
  google: { status: string; email: string; scopes: string[]; connected_at: string };
  runner: Runner | null;
  settings_saved: boolean;
  timezone: string;
  last_run: RunView | null;
  upstream: string;
  app_url: string;
  mcp_url: string;
};

export type Option = { value: string; label: string; detail?: string };
