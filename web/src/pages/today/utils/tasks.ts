import { type Brief, type TaskView, TIER_NAMES, type Tier } from "../../../../../shared/types";
import { localDayKey } from "../../../format";

export function visibleTasks(brief: Brief, workOnly: boolean) {
  return TIER_NAMES.flatMap((tier) => brief.tiers[tier]).filter((task) => !workOnly || task.scope === "work");
}

export function groupByProject(tasks: TaskView[]) {
  return [...Map.groupBy(tasks, (task) => task.project || "General")].sort(([a, first], [b, second]) => {
    if (a === "General") return 1;
    if (b === "General") return -1;
    return second.length - first.length || a.localeCompare(b);
  });
}

function hasOverduePlan({ tier, planned_date: plan }: TaskView, today: string) {
  if (tier !== "today" || !plan || plan >= today) return false;
  return new Date(`${plan}T00:00:00Z`).toJSON()?.slice(0, 10) === plan;
}

export function rankTasks(
  tasks: TaskView[],
  { today: todayStr, timezone: tz }: Brief,
  project: string | null,
  priority: string,
  personalOnly: boolean,
) {
  // Work-specific views keep their queues when Focus and Later are narrowed to personal tasks.
  const matching = tasks.filter((task) => priority === "ALL" || (task.priority || "auto") === priority);
  const work = matching.filter((t) => t.scope === "work" && (project === null || (t.project || "General") === project));
  const personalTasks = matching.filter((t) => t.scope === "personal");
  const filtered = personalOnly ? personalTasks : project === null ? matching : work;
  const byTier = (tier: Tier) => filtered.filter((t) => t.tier === tier);

  const prReviews = work.filter((t) => t.kind === "review");
  const focusReviews = personalOnly ? [] : prReviews;
  const followUpReviews = focusReviews.filter((t) => t.re_review && t.tier !== "later" && t.tier !== "stale");
  const freshReviewsToday = focusReviews.filter((t) => !t.re_review && (t.tier === "today" || t.tier === "now"));

  const nowItems = byTier("now");
  const nowIds = new Set(nowItems.map((t) => t.id));
  const focusNow = [...nowItems, ...followUpReviews.filter((t) => !nowIds.has(t.id))];
  const focusNowIds = new Set(focusNow.map((t) => t.id));

  const focusPersonalToday = filtered.filter(
    (t) =>
      t.scope === "personal" &&
      !focusNowIds.has(t.id) &&
      (t.priority === "urgent" ||
        t.priority === "high" ||
        localDayKey(t.due_date, tz) === todayStr ||
        t.planned_date === todayStr ||
        hasOverduePlan(t, todayStr)),
  );
  const focusPersonalIds = new Set(focusPersonalToday.map((t) => t.id));

  const todayWork = byTier("today").filter((t) => t.scope === "work" && !focusNowIds.has(t.id));
  const directToday = todayWork.filter((t) => !t.source_id);
  const trackedToday = todayWork.filter((t) => Boolean(t.source_id) && !(t.kind === "review" && !t.re_review));
  const weekItems = byTier("week").filter((t) => !focusNowIds.has(t.id) && !focusPersonalIds.has(t.id));

  const focusAll = [...focusNow, ...focusPersonalToday, ...directToday, ...trackedToday, ...weekItems];
  const directAsks = work.filter((t) => !t.source_id);
  const trackedWork = work.filter((t) => Boolean(t.source_id) && t.kind !== "review");
  const laterAndStale = [...byTier("stale"), ...byTier("later")];

  return {
    focusNow,
    focusPersonalToday,
    directToday,
    trackedToday,
    weekItems,
    focusAll,
    freshReviewsToday,
    directAsks,
    personalTasks,
    prReviews,
    followUpReviews: prReviews.filter((t) => t.re_review),
    firstTimeReviews: prReviews.filter((t) => !t.re_review),
    trackedWork,
    laterAndStale,
    staleItems: byTier("stale"),
    laterItems: byTier("later"),
  };
}
