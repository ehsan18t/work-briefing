import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { api } from "../../../api";
import { useAiOverview } from "../../../features/ai/hooks/useAiPanel";
import { showSyncOnlyShortcut } from "../../../features/ai/syncOnlyAvailability";

// Disabled in work presentation. Configuration visibility is not permission to invoke AI.
export function useSyncOnly(enabled: boolean) {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ["me"], queryFn: api.me, enabled });
  const owner = enabled && me.isSuccess ? me.data.user.email : "";
  const overview = useAiOverview(owner);
  const visible = !!owner && showSyncOnlyShortcut(overview);
  const locked = useRef(false);
  const request = useMutation({
    mutationFn: api.syncOnly,
    retry: false,
    networkMode: "always",
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["runs"] });
    },
  });
  return {
    owner,
    visible,
    request,
    start: (busy: boolean) => {
      if (!visible || busy || locked.current) return;
      locked.current = true;
      request.mutate(undefined, {
        onSettled: () => {
          locked.current = false;
        },
      });
    },
    reset: () => request.reset(),
  };
}
