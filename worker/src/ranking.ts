// A port of core/ranking.py, plus the hosted personal plan. Checked against Python fixtures.

export const TIERS = ["now", "today", "week", "stale", "handed_off", "later"] as const;
export type Tier = (typeof TIERS)[number];

export type RankSettings = {
  now_max: number;
  today_max: number;
  due_soon_days: number;
  week_days: number;
  overdue_stale_days: number;
  quiet_days: number;
  rsvp_days: number;
  fyi_days: number;
  group_reviews_from: number;
};

export type RankTask = {
  id: string;
  title: string;
  kind: string;
  origin: string;
  impact: string;
  priority?: string;
  due_date: string | null;
  planned_date: string | null;
  waiting_on_me: string;
  source_id: string | null;
  first_seen: string;
  last_activity: string;
  created_at: string;
  facts: Record<string, unknown>;
};

export type Ranked = { tier: Tier; reason: string; overdue: number; sort: (string | number)[] };

const DAY = 86_400_000;
const IMPACT = ["production", "release", "blocks", "none"];
const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, "": 2, low: 3 };

/** Python's datetime.fromisoformat, with naive values read as UTC. */
export function parseIso(value: string): number {
  const v = value.length === 10 ? `${value}T00:00:00` : value;
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(v) ? v : `${v}Z`);
}

export function localDay(value: string, tz: string): string {
  if (value.length === 10) return value;
  return dayIn(parseIso(value), tz);
}

export function dayIn(ms: number, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(ms),
  );
}

export function hourIn(ms: number, tz: string): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23" }).format(ms));
}

export function dueDay(due: string, tz: string): string {
  // Times without an explicit Z or +/-HH:MM offset come from the AI and are already local.
  if (due.length === 10 || !/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(due)) return due.slice(0, 10);
  return localDay(due, tz);
}

export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b.slice(0, 10)}T00:00:00Z`) - Date.parse(`${a.slice(0, 10)}T00:00:00Z`)) / DAY);
}

export function rank(t: RankTask, cfg: RankSettings, today: string, tz: string, now = Date.now()): Ranked {
  const due = t.due_date;
  const left = due ? daysBetween(today, dueDay(due, tz)) : null;
  const overdue = left !== null && left < 0 ? -left : 0;
  const { facts, kind } = t;
  const priority = (t.priority || "").toLowerCase();
  const priRank = PRIORITY_RANK[priority] ?? 2;
  const reReview = kind !== "review" || facts.re_review ? 0 : 1;
  const waiting = t.waiting_on_me;
  const quietMs = now - parseIso(t.last_activity || t.created_at);
  const code = Boolean(t.source_id);

  const out = (tier: Tier, reason: string): Ranked => {
    const impact = Math.max(0, IMPACT.indexOf(t.impact));
    return {
      tier,
      reason,
      overdue,
      sort: [-overdue, priRank, due || "9999", impact, reReview, waiting ? 0 : 1, t.first_seen, t.id],
    };
  };

  if (kind === "rsvp") {
    if (facts.series) return out("later", "recurring, no reply yet");
    const soon = left !== null && left <= cfg.rsvp_days;
    return out(soon ? "today" : "week", "no reply yet");
  }
  if (facts.handed_off) return out("handed_off", "");
  if (facts.doubt) return out("stale", String(facts.doubt));
  if (overdue > cfg.overdue_stale_days) return out("stale", "overdue, no recent activity");
  if (!code && left === null && quietMs > cfg.quiet_days * DAY)
    return out("stale", `quiet for ${Math.floor(quietMs / DAY)} days`);

  if (overdue) return out("now", `overdue by ${overdue} day${overdue > 1 ? "s" : ""}`);
  if (t.impact === "production") return out("now", "affects production");
  if (t.impact === "release" && (left === null || left >= 0)) return out("now", "blocks a release");
  if (left !== null && left <= cfg.due_soon_days) return out("now", waiting ? `${waiting} is waiting` : "");
  if (priority === "urgent") return out("now", "urgent priority");
  if (priority === "low") return out("later", "low priority");

  const flags = Array.isArray(facts.flags) ? (facts.flags as string[]) : [];
  if (waiting) {
    if (kind === "review" && code) return out("today", facts.re_review ? "follow-up review" : "review requested");
    return out("today", `${waiting} is waiting`);
  }
  if (flags.length) return out("today", "");
  if (t.impact === "blocks") return out("today", "blocks someone");
  if (priority === "high") return out("today", "high priority");
  if (!priority && facts.priority === "Highest") return out("today", "Highest priority in Jira");

  if (left !== null && left <= cfg.week_days) return out("week", "");
  if (facts.category === "In Progress" || kind === "qa")
    return out("week", Object.keys(facts).length ? "" : "QA asked of you");
  if (t.origin === "meeting") return out("week", "from a meeting");
  return out("later", "");
}

const ORIGIN: Record<string, string> = {
  meeting: "from a meeting",
  email: "asked by email",
  chat_dm: "asked in a direct message",
  chat_group: "asked in a group chat",
  chat_channel: "asked in a channel",
  github: "on GitHub",
  jira: "assigned in Jira",
  calendar: "from your calendar",
};

function shortDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

/** Ranking plus the personal plan, and a readable reason for every item. */
export function rankWithPlan(t: RankTask, cfg: RankSettings, today: string, tz: string, now = Date.now()): Ranked {
  const r = rank(t, cfg, today, tz, now);
  const plan = t.planned_date;
  // A plan due today or earlier raises a task to Today; a stronger Now reason is kept.
  if (plan && plan <= today && r.tier !== "now" && r.tier !== "handed_off") {
    const reason = plan === today ? "planned for today" : `planned for ${shortDay(plan)}`;
    return { ...r, tier: "today", reason: r.tier === "today" && r.reason ? r.reason : reason };
  }
  // A future plan defers a task out of Now/Today unless an earlier deadline demands attention first.
  if (plan && plan > today && (r.tier === "now" || r.tier === "today" || r.tier === "week")) {
    const dueBeforePlan = t.due_date ? dueDay(t.due_date, tz) < plan : false;
    if (!dueBeforePlan) {
      const planLeft = daysBetween(today, plan);
      const deferredTier: Tier = planLeft <= cfg.week_days ? "week" : "later";
      return { ...r, tier: deferredTier, reason: `planned for ${shortDay(plan)}` };
    }
  }
  if (!r.reason) r.reason = fallbackReason(t, today, tz);
  return r;
}

function fallbackReason(t: RankTask, today: string, tz: string): string {
  const flags = Array.isArray(t.facts.flags) ? (t.facts.flags as string[]) : [];
  if (flags.length) return flags.join(", ");
  if (t.due_date) {
    const left = daysBetween(today, dueDay(t.due_date, tz));
    if (left === 0) return "due today";
    if (left === 1) return "due tomorrow";
    return `due ${shortDay(dueDay(t.due_date, tz))}`;
  }
  if (t.planned_date) return `planned for ${shortDay(t.planned_date)}`;
  if (typeof t.facts.status === "string" && t.facts.status) return `${t.facts.status} in Jira`;
  if (t.kind === "review") return "review requested";
  return ORIGIN[t.origin] ?? "on your list";
}

export function compareSort(a: (string | number)[], b: (string | number)[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? "";
    const y = b[i] ?? "";
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}
