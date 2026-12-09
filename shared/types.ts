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

export type TaskView = {
  id: string;
  revision: number;
  title: string;
  project: string;
  kind: string;
  origin: string;
  status: string;
  due_date: string | null;
  planned_date: string | null;
  notes: string;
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

/** Omitted fields are kept; null clears a date; "" clears priority back to auto. */
export type TaskPatch = {
  revision: number;
  title?: string;
  planned_date?: string | null;
  due_date?: string | null;
  notes?: string;
  project?: string;
  priority?: Priority;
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
