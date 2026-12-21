import { useQuery } from "@tanstack/react-query";
import { api } from "../../../../api";
import { runnerReady } from "../guards";

export const hostedRunnerKey = (owner: string) => ["hosted-runner", owner] as const;

export function useHostedRunner(owner: string) {
  const status = useQuery({
    queryKey: hostedRunnerKey(owner),
    enabled: !!owner,
    retry: false,
    staleTime: 0,
    queryFn: () => api.hostedStatus(owner),
  });
  return {
    status,
    // A missing endpoint and a transport failure are both unknown, not legacy authorization.
    legacy:
      status.isSuccess &&
      !status.isFetching &&
      status.data.enrolled === false &&
      status.data.runtime === "off" &&
      status.data.reason === "runtime_off",
    ready: !!owner && status.isSuccess && runnerReady(status.data),
    enrolled: !!owner && status.data?.enrolled === true,
  };
}
