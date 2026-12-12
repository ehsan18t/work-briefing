import { Stack, UnstyledButton } from "@mantine/core";
import { IconArrowRight, IconGitPullRequest } from "@tabler/icons-react";
import { EmptyState } from "../../components/EmptyState";
import { TaskGroups } from "./TaskGroups";
import { TaskSection } from "./TaskSection";
import type { BriefFilters, TaskBuckets } from "./types/brief";
import { groupByProject } from "./utils/tasks";

export function Focus({
  buckets,
  filters,
  openReviews,
}: {
  buckets: TaskBuckets;
  filters: BriefFilters;
  openReviews: () => void;
}) {
  const firstReviews = buckets.freshReviewsToday.length;
  const filtered = filters.project !== null || filters.priority !== "ALL";
  const expandWeek = filtered || buckets.focusNow.length + buckets.directToday.length < 4;
  return (
    <>
      {firstReviews > 0 && (
        <UnstyledButton
          onClick={openReviews}
          className="tw:flex tw:items-center tw:gap-2 tw:text-body tw:text-accent tw:min-h-target tw:font-medium tw:mb-2 tw:hover:underline tw:*:shrink-0"
        >
          <IconGitPullRequest aria-hidden size={18} stroke={1.8} />
          {firstReviews} first-time PR {firstReviews === 1 ? "review" : "reviews"} waiting
          <IconArrowRight aria-hidden size={18} stroke={1.8} />
        </UnstyledButton>
      )}
      {!buckets.focusAll.length ? (
        <EmptyState message={filtered ? "No tasks match these filters." : "Nothing needs attention today."} />
      ) : filters.group === "project" ? (
        <TaskGroups groups={groupByProject(buckets.focusAll)} open={5} byProject />
      ) : (
        <Stack gap="md">
          <TaskSection title="Needs attention" tasks={buckets.focusNow} />
          <TaskSection title="Personal today" tasks={buckets.focusPersonalToday} />
          <TaskSection title="Direct asks" tasks={buckets.directToday} />
          <TaskSection title="Tracked for today" tasks={buckets.trackedToday} />
          <TaskGroups
            key={JSON.stringify([filters.project, filters.priority])}
            groups={[["This week", buckets.weekItems]]}
            open={expandWeek ? 1 : 0}
          />
        </Stack>
      )}
    </>
  );
}
