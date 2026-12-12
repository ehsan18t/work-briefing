import { notifications } from "@mantine/notifications";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../api";

export function useReminderActions(id: string) {
  const qc = useQueryClient();
  const { mutate, isPending } = useMutation({
    mutationFn: async (action: "complete" | "delete" | 15 | 60 | 180) => {
      if (action === "complete") {
        await api.completeReminder(id);
        return "Reminder completed";
      }
      if (action === "delete") {
        await api.deleteReminder(id);
        return "Reminder removed";
      }
      await api.snoozeReminder(id, { minutes: action });
      return "Reminder snoozed";
    },
    onSuccess: (message) => notifications.show({ message }),
    onError: (err: Error) => notifications.show({ color: "danger", title: "Failed", message: err.message }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["brief"] }),
  });
  return {
    pending: isPending,
    complete: () => mutate("complete"),
    remove: () => mutate("delete"),
    snooze: (minutes: 15 | 60 | 180) => () => mutate(minutes),
  };
}
