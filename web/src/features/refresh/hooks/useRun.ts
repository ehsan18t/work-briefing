import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { ACTIVE_RUN, api } from "../../../api";
import { useRunCompletion } from "./useRunCompletion";

const route = getRouteApi("/runs/$runId");

export function useRun() {
  const { runId } = route.useParams();
  const qc = useQueryClient();
  const tz =
    qc.getQueryData<{ timezone?: string }>(["brief"])?.timezone ??
    qc.getQueryData<{ timezone?: string }>(["me"])?.timezone;
  const q = useQuery({
    queryKey: ["run", runId],
    queryFn: () => api.run(runId),
    refetchInterval: (query) => (ACTIVE_RUN.includes(query.state.data?.run?.state ?? "") ? 4000 : false),
  });
  const run = q.data?.run;
  const active = run ? ACTIVE_RUN.includes(run.state) : false;
  useRunCompletion(q.isSuccess && run?.id === runId ? run : undefined, q.isFetchedAfterMount);

  return { run, tz, active, loading: q.isPending, error: q.error, retry: () => q.refetch() };
}
