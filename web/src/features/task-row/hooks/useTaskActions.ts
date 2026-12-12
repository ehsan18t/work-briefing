import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { TaskPatch, TaskView } from "../../../../../shared/types";
import { ApiError, api } from "../../../api";
import { useTaskNotice } from "../../../app/hooks/presentation";
import { day } from "../../../format";

/** Edits and status changes, with conflicts shown instead of silently lost. */
export function useTaskActions() {
  const notify = useTaskNotice();
  const qc = useQueryClient();
  const done = () =>
    Promise.all(["brief", "tasks", "task", "context"].map((key) => qc.invalidateQueries({ queryKey: [key] })));
  const onError = (err: Error) => {
    const conflict = err instanceof ApiError && err.status === 409;
    notify(
      {
        color: conflict ? "warning" : "danger",
        title: conflict ? "Changed elsewhere" : "Not saved",
        message: conflict ? "This task changed since you loaded it. The latest values are shown now." : err.message,
      },
      conflict ? "Task changed elsewhere. Refreshing." : "Task was not saved.",
    );
  };
  const status = useMutation({
    mutationFn: (v: { task: TaskView; action: "complete" | "drop" | "reopen" }) =>
      api.setStatus(v.task.id, v.action, v.task.revision),
    onSuccess: (d, v) => {
      const tz =
        qc.getQueryData<{ timezone?: string }>(["brief"])?.timezone ??
        qc.getQueryData<{ timezone?: string }>(["me"])?.timezone;
      notify(
        {
          message:
            v.action === "complete" && v.task.repeat_rule
              ? `${v.task.id} done. Next on ${day(d.task.due_date || d.task.planned_date, tz)}`
              : `${v.task.id} ${v.action === "complete" ? "done" : v.action === "drop" ? "dropped" : "reopened"}`,
        },
        "Task status updated.",
      );
    },
    onError,
    onSettled: done,
  });
  const edit = useMutation({
    mutationFn: (v: { id: string; patch: TaskPatch }) => api.editTask(v.id, v.patch),
    onError,
    onSettled: done,
  });
  return { status, edit };
}
