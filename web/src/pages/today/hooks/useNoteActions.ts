import { notifications } from "@mantine/notifications";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../api";

export function useNoteActions() {
  const qc = useQueryClient();
  const update = useMutation({
    mutationFn: ({ id, reopen }: { id: string; reopen: boolean }) =>
      reopen ? api.reopenNote(id) : api.dismissNote(id),
    onSuccess: (_data, { id, reopen }) =>
      notifications.show({ message: `${id} ${reopen ? "reopened" : "marked completed"}` }),
    onError: (err: Error, { reopen }) =>
      notifications.show({ color: "danger", title: reopen ? "Not reopened" : "Not saved", message: err.message }),
    onSettled: async () => {
      await Promise.all([qc.cancelQueries({ queryKey: ["brief"] }), qc.cancelQueries({ queryKey: ["context"] })]);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["brief"] }),
        qc.invalidateQueries({ queryKey: ["context"] }),
      ]);
    },
  });
  return {
    pending: update.isPending,
    toggle:
      (id: string, reopen = false) =>
      () =>
        update.mutate({ id, reopen }),
  };
}
