import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../api";
import { defaultLocalDateTime } from "../reminderTime";
import type { AddReminderProps, ReminderDraft } from "../types/Personal";

export function useAddReminder({ timezone, onClose }: AddReminderProps) {
  const qc = useQueryClient();
  const [initial] = useState(() => defaultLocalDateTime(timezone));
  const form = useForm<ReminderDraft>({ initialValues: { title: "", ...initial, repeat: null, notes: "" } });
  const add = useMutation({
    mutationFn: ({ title, date, time, repeat, notes }: ReminderDraft) =>
      api.addReminder({
        title: title.trim(),
        remind_at: `${date} ${time}`,
        ...(repeat ? { repeat_rule: repeat } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["brief"] });
      notifications.show({ color: "success", message: "Reminder scheduled" });
    },
    onError: (err: Error) => notifications.show({ color: "danger", title: "Not saved", message: err.message }),
  });
  const submit = form.onSubmit((values) => {
    if (values.title.trim() && !add.isPending) add.mutate(values, { onSuccess: onClose });
  });
  return { form, submit, pending: add.isPending };
}
