import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { ACTIVE_RUN, api } from "../../../api";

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
  const last = useRef(latest?.state);
  useEffect(() => {
    if (last.current && ACTIVE_RUN.includes(last.current) && latest && !ACTIVE_RUN.includes(latest.state)) {
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["me"] });
    }
    last.current = latest?.state;
  }, [latest, qc]);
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
