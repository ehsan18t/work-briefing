import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { useMemo } from "react";
import { api } from "../../../api";
import { useScopeMode } from "../../../app/hooks/presentation";
import { useLatestRun } from "../../../features/refresh/hooks/useLatestRun";
import { latestWithSyncReceipt } from "../syncOnlyFeedback";
import { visibleTasks } from "../utils/tasks";
import { useSyncOnly } from "./useSyncOnly";

export function useToday() {
  const brief = useQuery({ queryKey: ["brief"], queryFn: api.brief });
  const b = brief.data;
  const scopeMode = useScopeMode();
  const workOnly = scopeMode === "work";
  const run = useLatestRun(!workOnly);
  const sync = useSyncOnly(!workOnly);
  const latestRun = latestWithSyncReceipt(run.latest, sync.request.data?.run);
  const { tab = "focus" } = useSearch({ from: "/" });
  const allTasks = useMemo(() => (b ? visibleTasks(b, workOnly) : []), [b, workOnly]);
  const personalOnly = scopeMode === "personal" && (tab === "focus" || tab === "later" || tab === "personal");
  const scopedTasks = personalOnly ? allTasks.filter((t) => t.scope === "personal") : allTasks;
  const scoped = workOnly || personalOnly;
  const stats = b
    ? [
        { label: "open", value: scoped ? scopedTasks.length : b.counts.open },
        {
          label: "overdue",
          value: scoped ? scopedTasks.filter((t) => (t.overdue ?? 0) > 0).length : b.counts.overdue,
        },
        ...(!workOnly ? [{ label: "done in 24h", value: b.counts.closed_today }] : []),
      ]
    : [];

  return {
    brief: b,
    workOnly,
    run,
    sync,
    latestRun,
    tasks: allTasks,
    stats,
    loading: brief.isPending,
    error: brief.error,
    retry: () => brief.refetch(),
  };
}
