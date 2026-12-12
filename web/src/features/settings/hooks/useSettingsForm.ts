import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "../../../api";
import { createDraft, serializeDraft } from "../draft";
import type { SettingsDraft, SettingsFormProps } from "../types/form";

export function useSettingsForm({ initial, version: initialVersion }: SettingsFormProps) {
  const qc = useQueryClient();
  const [initialDraft] = useState(() => createDraft(initial));
  const form = useForm({ initialValues: initialDraft });
  const version = useRef(initialVersion);
  const lastSeen = useRef(initialVersion);
  useEffect(() => {
    if (initialVersion === lastSeen.current) return;
    lastSeen.current = initialVersion;
    if (form.isDirty() || version.current === initialVersion) return;
    version.current = initialVersion;
    form.setInitialValues(createDraft(initial));
    form.reset();
  }, [form, initial, initialVersion]);

  const save = useMutation({
    mutationFn: (draft: SettingsDraft) => api.saveSettings(serializeDraft(draft), version.current),
    onSuccess: (d, submitted) => {
      version.current = d.version;
      // Keep edits made while the request was in flight.
      if (form.getValues() === submitted) {
        form.setInitialValues(createDraft(d.settings));
        form.reset();
      } else {
        form.setInitialValues(submitted);
        form.resetDirty(submitted);
      }
      notifications.show({ color: "success", message: "Settings saved. They apply from the next refresh." });
      qc.invalidateQueries({ queryKey: ["me"] });
      qc.invalidateQueries({ queryKey: ["settings"] });
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["money"] });
    },
    onError: (err: Error) => {
      if (err instanceof ApiError && err.status === 409) {
        notifications.show({
          color: "warning",
          title: "Changed in another tab",
          message: "Reload the page to see them.",
        });
        return;
      }
      notifications.show({ color: "danger", title: "Not saved", message: err.message, autoClose: 10_000 });
    },
  });

  const discovered = useQuery({ queryKey: ["discovered"], queryFn: api.discovered });
  return {
    opts: discovered.data?.options ?? {},
    form,
    dirty: form.isDirty(),
    pending: save.isPending,
    save: () => save.mutate(form.getValues()),
  };
}
