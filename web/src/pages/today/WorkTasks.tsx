import { Stack } from "@mantine/core";
import { TIER_NAMES } from "../../../../shared/types";
import { EmptyState } from "../../components/EmptyState";
import { SectionHeader } from "../../components/SectionHeader";
import { TIER_LABEL } from "./constants/labels";
import { TaskGroups } from "./TaskGroups";
import { TaskSection } from "./TaskSection";
import type { TaskBuckets } from "./types/brief";
import { groupByProject } from "./utils/tasks";

export function WorkTasks({ view, buckets, byProject }: { view: string; buckets: TaskBuckets; byProject: boolean }) {
  if (view === "reviews") {
    if (!buckets.prReviews.length) return <EmptyState message="No open PR reviews match the current filters." />;
    return (
      <Stack gap="lg">
        <TaskSection
          title="Follow-up reviews"
          tasks={buckets.followUpReviews}
          subtitle="PRs you already reviewed once"
        />
        {buckets.firstTimeReviews.length > 0 && (
          <section>
            <SectionHeader title="First-time reviews" count={buckets.firstTimeReviews.length} />
            <TaskGroups groups={groupByProject(buckets.firstTimeReviews)} open={2} byProject />
          </section>
        )}
      </Stack>
    );
  }
  if (view === "later") {
    if (!buckets.laterAndStale.length)
      return <EmptyState message="Nothing deferred, low-priority or stale right now." />;
    if (byProject) return <TaskGroups groups={groupByProject(buckets.laterAndStale)} open={4} byProject />;
    return (
      <Stack gap="lg">
        <TaskSection title="Still relevant?" tasks={buckets.staleItems} subtitle="Quiet or possibly finished" />
        <TaskSection
          title="Later & deferred"
          tasks={buckets.laterItems}
          subtitle="Low priority, scheduled later, or undated"
        />
      </Stack>
    );
  }
  const tracked = view === "tracked";
  const tasks = tracked ? buckets.trackedWork : buckets.directAsks;
  if (!tasks.length)
    return (
      <EmptyState
        message={
          tracked
            ? "No Jira tickets or own PRs match the current filters."
            : "No direct requests match the current filters."
        }
      />
    );
  if (byProject) return <TaskGroups groups={groupByProject(tasks)} open={5} byProject />;
  const visible = tracked ? (["now", "today", "week"] as const) : TIER_NAMES;
  return (
    <Stack gap="lg">
      {visible.map((tier) => (
        <TaskSection key={tier} title={TIER_LABEL[tier]} tasks={tasks.filter((t) => t.tier === tier)} />
      ))}
      {tracked && (
        <TaskGroups
          open={0}
          groups={(["handed_off", "later", "stale"] as const).map((tier) => [
            TIER_LABEL[tier],
            tasks.filter((t) => t.tier === tier),
          ])}
        />
      )}
    </Stack>
  );
}
