import { notifications } from "@mantine/notifications";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../api";

/** Cancels a queued or running refresh; what it saved so far is kept. */
export function useCancelRun(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.cancelRun(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["runs"] });
      qc.invalidateQueries({ queryKey: ["run", id] });
      notifications.show({ message: "Refresh cancelled. Anything it saved before stopping is kept." });
    },
    onError: (err: Error) => {
      qc.invalidateQueries({ queryKey: ["runs"] });
      notifications.show({ color: "danger", title: "Not cancelled", message: err.message });
    },
  });
}
