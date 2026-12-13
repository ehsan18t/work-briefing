import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { Settings } from "../../../../../shared/types";
import { ApiError, api } from "../../../api";
import { createDraft, serializeDraft } from "../draft";
import type { FormProps, SettingsDraft, SettingsFormProps } from "../types/form";

// After resetDirty(submitted), Mantine's aggregate status can miss edits made during the save.
function hasDraftChanges(form: FormProps["form"]) {
  return Object.keys(form.getValues()).some((key) => form.isDirty(key));
}

function settingsConflict(error: Error | null) {
  return error instanceof ApiError && error.status === 409 && error.code === "conflict" ? error : null;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Compare persisted fields, not random row IDs. Lists have no stable identity, so never zip or merge their rows.
function compareSettings(base: Settings, local: Settings, saved: Settings) {
  const changes: { path: string; mine: string; latest: string; overlap: boolean; apply: () => void }[] = [];
  const merged = structuredClone(saved);
  function visit(
    before: Record<string, unknown>,
    draft: Record<string, unknown>,
    target: Record<string, unknown>,
    path: string[],
  ) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(draft)])) {
      const original = Object.hasOwn(before, key) ? before[key] : undefined;
      const edited = Object.hasOwn(draft, key) ? draft[key] : undefined;
      const current = Object.hasOwn(target, key) ? target[key] : undefined;
      const field = [...path, key];
      if (record(original) && record(edited) && record(current)) {
        visit(original, edited, current, field);
        continue;
      }
      const previous = JSON.stringify(original);
      const mine = JSON.stringify(edited);
      const latest = JSON.stringify(current);
      if (mine === previous || mine === latest) continue;
      changes.push({
        path: field.join(" → "),
        mine: mine ?? "Removed",
        latest: latest ?? "Removed",
        overlap: latest !== previous,
        apply: () => {
          if (edited === undefined) delete target[key];
          else
            Object.defineProperty(target, key, { value: edited, enumerable: true, writable: true, configurable: true });
        },
      });
    }
  }
  visit(base, local, merged, []);
  return { changes, merged };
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
      if (settingsConflict(err)) {
        notifications.show({
          color: "warning",
          title: "Changed in another tab",
          message: "Your edits are still here. Compare them with the saved settings.",
        });
        return;
      }
      notifications.show({ color: "danger", title: "Not saved", message: err.message, autoClose: 10_000 });
    },
  });

  const conflict = settingsConflict(save.error);
  const seenVersion = useRef(initialVersion);
  const [choices, setChoices] = useState<Record<number, string>>({});
  const compare = useMutation({
    mutationFn: async () => {
      const draft = form.getValues();
      const local = serializeDraft(draft);
      const baseline = serializeDraft(form.getInitialValues());
      // The 409 response does not flag unreadable settings that fell back to defaults.
      const latest = await api.settings();
      // Even an unreadable revision rules out choosing an older snapshot on retry.
      if (Number.isSafeInteger(latest.version)) seenVersion.current = Math.max(seenVersion.current, latest.version);
      const reported = conflict?.body.version;
      if (
        latest.invalid ||
        !Number.isSafeInteger(latest.version) ||
        latest.version <= version.current ||
        (typeof reported === "number" && latest.version < reported) ||
        latest.version < Math.max(seenVersion.current, initialVersion)
      ) {
        throw new Error("Could not verify the latest settings. Your edits are still here. Try again.");
      }
      const saved = createDraft(latest.settings);
      const roundTrip = serializeDraft(saved);
      if (
        JSON.stringify(roundTrip.chat.user_name_overrides) !== JSON.stringify(latest.settings.chat.user_name_overrides)
      ) {
        throw new Error("Saved name overrides cannot be represented in this form. Your draft is unchanged.");
      }
      const current = form.getValues();
      return {
        draft: current,
        saved,
        version: latest.version,
        ...compareSettings(baseline, draft === current ? local : serializeDraft(current), latest.settings),
      };
    },
    onError: (error) => {
      notifications.show({ color: "danger", title: "Could not compare settings", message: error.message });
    },
  });
  const comparison = compare.data;
  const outdated = !!comparison && (comparison.version < initialVersion || comparison.draft !== form.getValues());
  const undecided = !!comparison?.changes.some((change, index) => change.overlap && !choices[index]);

  function resolve(reapply: boolean) {
    if (!comparison || outdated || comparison.draft !== form.getValues() || (reapply && undecided)) return;
    const { saved, changes, merged } = comparison;
    version.current = comparison.version;
    form.setInitialValues(saved);
    form.reset();
    if (reapply) {
      for (const [i, change] of changes.entries()) {
        if (!change.overlap || choices[i] === "mine") change.apply();
      }
      const next = createDraft(merged);
      // Use the new baseline's render keys so unchanged or reverted lists stay clean.
      next.projects.forEach((row, i) => {
        row.rowId = saved.projects[i]?.rowId ?? row.rowId;
      });
      next.github.repos.forEach((row, i) => {
        row.rowId = saved.github.repos[i]?.rowId ?? row.rowId;
      });
      form.setValues(next);
    }
    compare.reset();
    save.reset();
  }

  useEffect(() => {
    if (conflict || initialVersion <= version.current || save.isPending || hasDraftChanges(form)) return;
    version.current = initialVersion;
    form.setInitialValues(createDraft(initial));
    form.reset();
  }, [conflict, form, initial, initialVersion, save.isPending]);

  const discovered = useQuery({ queryKey: ["discovered"], queryFn: api.discovered });
  return {
    opts: discovered.data?.options ?? {},
    form,
    dirty: hasDraftChanges(form),
    pending: save.isPending,
    conflict: !!conflict,
    comparing: compare.isPending,
    comparison,
    choices,
    choose: (index: number, value: string) => setChoices((old) => ({ ...old, [index]: value })),
    outdated,
    undecided,
    close: compare.reset,
    resolve,
    save: () => {
      if (conflict) {
        setChoices({});
        compare.mutate();
      } else save.mutate(form.getValues());
    },
  };
}
