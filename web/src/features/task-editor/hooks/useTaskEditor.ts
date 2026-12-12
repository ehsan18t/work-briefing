import { useForm } from "@mantine/form";
import { useEffect, useRef, useState } from "react";
import type { TaskPatch, TaskView } from "../../../../../shared/types";
import { useScopeMode, useTaskNotice } from "../../../app/hooks/presentation";
import { localDayKey } from "../../../format";
import type { TaskDraft } from "../types/TaskDraft";
import { useTaskPatch } from "./useTaskPatch";

function draftOf(task: TaskView, tz?: string): TaskDraft {
  const { title, scope, planned_date, priority, project, repeat_rule, notes } = task;
  return {
    title,
    scope,
    planned_date,
    priority,
    project,
    repeat_rule,
    notes,
    due_date: task.due_date ? localDayKey(task.due_date, tz) : null,
  };
}

export function useTaskEditor(task: TaskView, tz: string | undefined, onDone: () => void) {
  const workOnly = useScopeMode() === "work";
  const notify = useTaskNotice();
  const form = useForm<TaskDraft>({ initialValues: draftOf(task, tz) });
  const [base, setBase] = useState(task);
  const [conflict, setConflict] = useState<TaskView | null>(null);
  const save = useTaskPatch(task.id, setConflict);
  const panel = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (conflict) panel.current?.scrollTo(0, 0);
    panel.current?.focus({ preventScroll: true });
  }, [conflict]);

  function reset(latest: TaskView) {
    const next = draftOf(latest, tz);
    setBase(latest);
    form.setValues(next);
    form.resetDirty(next);
    setConflict(null);
  }
  // Background refreshes must not replace a user's unsaved draft.
  useEffect(() => {
    if (task.revision > base.revision && !form.isDirty()) reset(task);
  });
  function submitRevision(revision: number) {
    const v = form.getValues();
    if (save.isPending || !v.title.trim()) return;
    const original = draftOf(base, tz);
    const patch: TaskPatch = { revision };
    if (v.title !== original.title) patch.title = v.title;
    if (v.planned_date !== original.planned_date) patch.planned_date = v.planned_date;
    if (v.due_date !== original.due_date) patch.due_date = v.due_date;
    if (v.priority !== original.priority) patch.priority = v.priority;
    if (v.repeat_rule !== original.repeat_rule) patch.repeat_rule = v.repeat_rule;
    if (v.project !== original.project) patch.project = v.project;
    if (v.notes !== original.notes) patch.notes = v.notes;
    if (!workOnly && v.scope !== original.scope) patch.scope = v.scope;
    save.mutate(patch, {
      onSuccess: ({ task: saved }) => {
        notify({ message: `Saved ${saved.id}` }, "Work task saved.");
        onDone();
      },
    });
  }
  return {
    panel,
    form,
    pending: save.isPending,
    conflict,
    submit: form.onSubmit(() => {
      if (!conflict && form.isDirty()) submitRevision(base.revision);
    }),
    overwrite: () => conflict && submitRevision(conflict.revision),
    reload: () => conflict && reset(conflict),
  };
}
