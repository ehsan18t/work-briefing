import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "../../../api";
import { createDraft, serializeDraft } from "../draft";
import type { FormProps, SettingsDraft, SettingsFormProps } from "../types/form";

// After resetDirty(submitted), Mantine's aggregate status can miss edits made during the save.
function hasDraftChanges(form: FormProps["form"]) {
  return Object.keys(form.getValues()).some((key) => form.isDirty(key));
}

export function useSettingsForm({ initial, version: initialVersion }: SettingsFormProps) {
  const qc = useQueryClient();
  const [initialDraft] = useState(() => createDraft(initial));
  const form = useForm({ initialValues: initialDraft });
  const version = useRef(initialVersion);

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
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["task"] });
      qc.invalidateQueries({ queryKey: ["context"] });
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

  useEffect(() => {
    if (initialVersion <= version.current || save.isPending || hasDraftChanges(form)) return;
    version.current = initialVersion;
    form.setInitialValues(createDraft(initial));
    form.reset();
  }, [form, initial, initialVersion, save.isPending]);

  const discovered = useQuery({ queryKey: ["discovered"], queryFn: api.discovered });
  return {
    opts: discovered.data?.options ?? {},
    form,
    dirty: hasDraftChanges(form),
    pending: save.isPending,
    save: () => save.mutate(form.getValues()),
  };
}
