import { useForm } from "@mantine/form";
import { useDisclosure, useMediaQuery } from "@mantine/hooks";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../../../api";
import { useScopeMode, useTaskNotice } from "../../../app/hooks/presentation";
import { newOpId } from "../../../format";
import type { TaskDraft } from "../types/TaskDraft";

export function useNewTask() {
  const mode = useScopeMode();
  const tab = useRouterState({
    select: ({ location }) => (location.pathname === "/" ? location.search.tab : undefined),
  });
  const workView = tab === "direct" || tab === "reviews" || tab === "tracked";
  const personal = tab === "personal" || (mode === "personal" && !workView);
  const scope = mode !== "work" && personal ? "personal" : "work";
  const notify = useTaskNotice();
  const qc = useQueryClient();
  const [opened, { open, close }] = useDisclosure();
  const fullScreen = useMediaQuery("(width < 36em)");
  const [opId, setOpId] = useState(newOpId);
  const form = useForm<TaskDraft>({
    initialValues: {
      title: "",
      scope,
      planned_date: null,
      due_date: null,
      priority: "",
      repeat_rule: "",
      notes: "",
      project: "",
    },
  });
  const add = useMutation({
    mutationFn: (v: TaskDraft) =>
      api.addTask({
        title: v.title.trim(),
        scope: mode === "work" ? "work" : v.scope,
        planned_date: v.planned_date,
        ...(v.due_date ? { due_date: v.due_date } : {}),
        ...(v.priority ? { priority: v.priority } : {}),
        ...(v.repeat_rule ? { repeat_rule: v.repeat_rule } : {}),
        ...(v.notes.trim() ? { notes: v.notes.trim() } : {}),
        ...(v.project.trim() ? { project: v.project.trim() } : {}),
        op_id: opId,
      }),
    onSuccess: ({ task }) => {
      notify({ color: "success", title: "Task added", message: task.title }, "Work task added.");
      close();
      setOpId(newOpId());
      form.reset();
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["context"] });
    },
    onError: (err: Error) =>
      notify({ color: "danger", title: "Task could not be added", message: err.message }, "Task could not be added."),
  });
  function start() {
    // A dismissed draft retains its chosen scope, including after switching tabs.
    if (!form.isDirty()) {
      form.setFieldValue("scope", scope);
      form.resetDirty();
    }
    open();
  }
  const submit = form.onSubmit((v) => {
    if (v.title.trim() && !add.isPending) add.mutate(v);
  });
  return { opened, start, close, form, submit, fullScreen, pending: add.isPending };
}
