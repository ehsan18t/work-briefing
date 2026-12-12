import { notifications } from "@mantine/notifications";
import { useQueryClient } from "@tanstack/react-query";

export function useConnectionActions() {
  const qc = useQueryClient();
  const onError = (err: Error) =>
    notifications.show({ color: "danger", title: "Failed", message: err.message, autoClose: 10_000 });
  const done = () => qc.invalidateQueries({ queryKey: ["me"] });

  return { onError, done };
}
