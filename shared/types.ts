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

export type AgendaNote = {
  kind: "quick" | "full";
  body: string;
  date: string;
  link: string;
};

export type MeetingNoteTab = {
  kind: "quick" | "full";
  body: string;
};

export type SeriesDoc = {
  file_id: string;
  title: string;
  link: string;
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
  note_tab?: MeetingNoteTab | null;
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

export type MeetingContextEvent = {
  id: string;
  title: string;
  start: string;
  end: string;
  day: string;
  all_day: boolean;
  rsvp: string;
  organizer: string;
  attendees: string[];
  link: string;
  meet_link: string;
  location: string;
  project: string;
  series_docs: SeriesDoc[];
};

export type MeetingPrepBullet = {
  text: string;
  refs: string[];
};

export type MeetingTaskReason = {
  reason: string;
  quote?: string;
  edge?: string;
};

export type MeetingContextBundle = ContextBundle & {
  event: MeetingContextEvent;
  series_meetings: MeetingMemory[];
  brief_mode?: "ai" | "deterministic" | "live";
  prep_bullets?: MeetingPrepBullet[];
  task_reasons?: Record<string, MeetingTaskReason>;
  waiting_reasons?: Record<string, string>;
  done_since_last?: TaskView[];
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
  why?: string;
  link: string;
  calendar_series_id?: string;
};

export type TaskDetail = {
  task: TaskView;
  evidence: Evidence[];
  history: { at: string; actor: string; action: string; changes: Record<string, unknown> }[];
};

export type SourceState = { state: string; detail: string };

export type RunView = {
  ai_mode: string;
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

// ---- Money Tracker types ----

export const MONEY_ACCOUNT_TYPES = ["bank", "mfs", "cash", "savings", "dps_fdr", "credit_card"] as const;
export type MoneyAccountType = (typeof MONEY_ACCOUNT_TYPES)[number];

export const MONEY_TX_KINDS = ["expense", "income", "transfer", "refund", "adjustment"] as const;
export type MoneyTxKind = (typeof MONEY_TX_KINDS)[number];

export const MONEY_BILL_CYCLES = ["weekly", "monthly", "quarterly", "yearly"] as const;
export type MoneyBillCycle = (typeof MONEY_BILL_CYCLES)[number];

export const MONEY_BILL_STATUSES = ["active", "paused", "trial", "cancelled"] as const;
export type MoneyBillStatus = (typeof MONEY_BILL_STATUSES)[number];

export const MONEY_PLANNED_STATUSES = ["planned", "partial", "paid", "cancelled"] as const;
export type MoneyPlannedStatus = (typeof MONEY_PLANNED_STATUSES)[number];

export const MONEY_IOU_DIRECTIONS = ["owed_to_me", "i_owe"] as const;
export type MoneyIouDirection = (typeof MONEY_IOU_DIRECTIONS)[number];

export const MONEY_IOU_STATUSES = ["open", "partial", "settled", "forgiven"] as const;
export type MoneyIouStatus = (typeof MONEY_IOU_STATUSES)[number];

export type MoneyAccountView = {
  id: string;
  name: string;
  aliases: string[];
  type: MoneyAccountType;
  currency: string;
  opening_balance_minor: number;
  balance_minor: number;
  earmarked_minor: number;
  available_minor: number;
  credit_limit_minor: number;
  statement_day: number | null;
  due_day: number | null;
  archived: boolean;
  revision: number;
  created_at: string;
  updated_at: string;
};

export type MoneyCategoryView = {
  id: string;
  name: string;
  kind: "expense" | "income";
  color: string;
  is_default: boolean;
  archived: boolean;
  sort_order: number;
};

export type MoneyTransactionView = {
  id: string;
  kind: MoneyTxKind;
  amount_minor: number;
  currency: string;
  fee_minor: number;
  account_id: string | null;
  account_name: string;
  to_account_id: string | null;
  to_account_name: string;
  category: string;
  merchant: string;
  note: string;
  tags: string[];
  occurred_on: string;
  budget_month: string;
  planned_expense_id: string | null;
  bill_id: string | null;
  iou_id: string | null;
  goal_id: string | null;
  split_group_id: string | null;
  deleted_at: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
};

export type MoneyBillUrgency = "ok" | "soft_due" | "soon" | "hard_due" | "overdue";

export type MoneyBillView = {
  id: string;
  name: string;
  category: string;
  amount_kind: "fixed" | "variable";
  expected_amount_minor: number;
  last_paid_amount_minor: number | null;
  currency: string;
  account_id: string | null;
  account_name: string;
  pay_to_account_id: string | null;
  pay_to_account_name: string;
  cycle: MoneyBillCycle;
  due_day: number;
  soft_due_day: number | null;
  soft_days_before: number | null;
  next_due_date: string;
  next_soft_due_date: string | null;
  auto_pay: boolean;
  status: MoneyBillStatus;
  remind_days_before: number;
  notes: string;
  urgency: MoneyBillUrgency;
  price_jump_pct: number | null;
  revision: number;
  created_at: string;
  updated_at: string;
};

export type MoneyPlannedExpenseView = {
  id: string;
  title: string;
  category: string;
  estimated_minor: number;
  paid_minor: number;
  remaining_minor: number;
  actual_minor: number | null;
  currency: string;
  target_month: string | null;
  due_date: string | null;
  account_id: string | null;
  account_name: string;
  emi_group_id: string | null;
  emi_index: number | null;
  emi_total: number | null;
  task_id: string | null;
  reminder_id: string | null;
  status: MoneyPlannedStatus;
  notes: string;
  tags: string[];
  revision: number;
  created_at: string;
  updated_at: string;
};

export type MoneyIouView = {
  id: string;
  person: string;
  direction: MoneyIouDirection;
  principal_minor: number;
  remaining_minor: number;
  currency: string;
  is_preexisting: boolean;
  account_id: string | null;
  source_tx_id: string | null;
  due_date: string | null;
  status: MoneyIouStatus;
  note: string;
  revision: number;
  created_at: string;
  updated_at: string;
};

export type MoneyPersonSummary = {
  person: string;
  owed_to_me_minor: number;
  i_owe_minor: number;
  net_minor: number;
  open_count: number;
  items: MoneyIouView[];
};

export type MoneySavingsGoalView = {
  id: string;
  name: string;
  target_minor: number;
  opening_saved_minor: number;
  contributed_minor: number;
  saved_minor: number;
  remaining_minor: number;
  pct: number;
  currency: string;
  linked_account_id: string | null;
  linked_account_name: string;
  status: "active" | "completed" | "archived";
  notes: string;
  avg_monthly_saved_minor: number;
  planned_eta_months: number | null;
  planned_eta_month: string | null;
  actual_eta_months: number | null;
  actual_eta_month: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
};

export type MoneyBudgetStatus = {
  id: string | null;
  category: string;
  month: string;
  limit_minor: number;
  spent_minor: number;
  remaining_minor: number;
  pct: number;
  last_month_spent_minor: number;
  pace_status: "ok" | "watch" | "over";
};

export type MoneySpendDriver = {
  category: string;
  spent_minor: number;
  budget_minor: number | null;
  last_month_minor: number;
  delta_minor: number;
  share_pct: number;
  top_merchants: { merchant: string; amount_minor: number }[];
};

export type MoneyGuardrails = {
  month: string;
  currency: string;
  days_in_month: number;
  days_elapsed: number;
  days_left: number;
  liquid_total_minor: number;
  savings_accounts_minor: number;
  credit_card_debt_minor: number;
  net_worth_minor: number;
  unassigned_net_outflow_minor: number;
  unassigned_count: number;
  unpaid_bills_this_month_minor: number;
  planned_this_month_minor: number;
  i_owe_minor: number;
  owed_to_me_minor: number;
  monthly_savings_target_minor: number;
  monthly_savings_is_override: boolean;
  saved_this_month_minor: number;
  remaining_savings_target_minor: number;
  earmarked_liquid_minor: number;
  early_salary_ringfenced_minor: number;
  safe_to_spend_minor: number;
  daily_allowance_minor: number;
  month_income_minor: number;
  month_expense_minor: number;
  month_discretionary_minor: number;
  daily_burn_rate_minor: number;
  projected_month_end_safe_minor: number;
  projected_savings_breach_date: string | null;
  required_daily_cap_minor: number;
  status: "on_track" | "caution" | "at_risk";
  drivers: MoneySpendDriver[];
  explanations: string[];
};

export type MoneyLocationBreakdown = {
  bank_minor: number;
  mfs_minor: number;
  cash_minor: number;
  savings_minor: number;
  credit_card_minor: number;
  liquid_minor: number;
  unassigned_outflow_minor: number;
  unassigned_count: number;
};

export type MoneySummary = {
  month: string;
  today: string;
  currency: string;
  locations: MoneyLocationBreakdown;
  accounts: MoneyAccountView[];
  guardrails: MoneyGuardrails;
  goals: MoneySavingsGoalView[];
  budgets: MoneyBudgetStatus[];
  upcoming_bills: MoneyBillView[];
  planned_this_month: MoneyPlannedExpenseView[];
  planned_next_month: MoneyPlannedExpenseView[];
  planned_undated: MoneyPlannedExpenseView[];
  people: MoneyPersonSummary[];
  income_by_source: { source: string; amount_minor: number; count: number }[];
  expense_by_category: { category: string; amount_minor: number; count: number }[];
  recent_transactions: MoneyTransactionView[];
  categories: MoneyCategoryView[];
  previous_month_unfinished_planned: MoneyPlannedExpenseView[];
};

export type MoneyForecastMonth = {
  month: string;
  expected_income_minor: number;
  ringfenced_income_minor: number;
  bills_minor: number;
  planned_minor: number;
  savings_target_minor: number;
  projected_free_minor: number;
  bill_items: { id: string; name: string; due_date: string; amount_minor: number }[];
  planned_items: { id: string; title: string; due_date: string | null; remaining_minor: number }[];
};

export type MoneyAffordabilityResult = {
  amount_minor: number;
  month: string;
  currency: string;
  verdict: "comfortable" | "tight" | "cuts_savings" | "over_budget";
  safe_before_minor: number;
  safe_after_minor: number;
  daily_allowance_before_minor: number;
  daily_allowance_after_minor: number;
  savings_target_minor: number;
  savings_remaining_after_minor: number;
  summary: string;
  tradeoffs: string[];
};
