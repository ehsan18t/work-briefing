import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ACTIVE_RUN, api } from "../../../api";
import { useRunCompletion } from "./useRunCompletion";

/** The latest run, polled while it is active. A finished run refreshes the brief. */
export function useLatestRun(enabled = true) {
  const qc = useQueryClient();
  const runs = useQuery({
    queryKey: ["runs"],
    queryFn: api.runs,
    enabled,
    refetchInterval: (q) => (ACTIVE_RUN.includes(q.state.data?.runs[0]?.state ?? "") ? 4000 : false),
  });
  const latest = runs.data?.runs[0] ?? null;
  useRunCompletion(enabled && runs.isSuccess ? runs.data.runs : undefined, runs.isFetchedAfterMount);
  const refresh = useMutation({
    mutationFn: (o: { debug?: boolean; backfillDays?: number }) => api.refresh(o.debug ?? false, o.backfillDays ?? 0),
    onSuccess: (d) => {
      qc.invalidateQueries({ queryKey: ["runs"] });
      if (!d.created) notifications.show({ message: "A refresh is already running." });
    },
    onError: (err: Error) =>
      notifications.show({ color: "danger", title: "Refresh not started", message: err.message }),
  });
  return {
    runs,
    latest,
    refresh,
    active: ACTIVE_RUN.includes(latest?.state ?? ""),
    start: () => refresh.mutate({}),
    loading: runs.isPending,
    error: runs.error,
  };
}
