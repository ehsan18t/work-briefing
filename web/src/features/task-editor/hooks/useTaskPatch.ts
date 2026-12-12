import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { TaskDetail, TaskPatch, TaskView } from "../../../../../shared/types";
import { ApiError, api } from "../../../api";
import { isWorkTask, useScopeMode, useTaskNotice } from "../../../app/hooks/presentation";

function isConflictTask(value: unknown): value is TaskView {
  return (
    !!value && typeof value === "object" && "id" in value && "revision" in value && "title" in value && "scope" in value
  );
}

export function useTaskPatch(id: string, onConflict?: (latest: TaskView) => void) {
  const qc = useQueryClient();
  const notify = useTaskNotice();
  const workOnly = useScopeMode() === "work";
  function update(task: TaskView) {
    qc.setQueryData<TaskDetail>(["task", id], (detail) => detail && { ...detail, task });
    qc.invalidateQueries({ queryKey: ["tasks"] });
    qc.invalidateQueries({ queryKey: ["brief"] });
    qc.invalidateQueries({ queryKey: ["task", id] });
    qc.invalidateQueries({ queryKey: ["context"] });
  }
  return useMutation({
    mutationFn: (patch: TaskPatch) => api.editTask(id, patch),
    onSuccess: ({ task }) => update(task),
    onError: (err: Error) => {
      if (err instanceof ApiError && err.status === 409 && isConflictTask(err.body.task)) {
        const latest = err.body.task;
        // Never display a private title in the conflict prompt.
        if (workOnly && (!isWorkTask(latest) || latest.id !== id)) {
          update(latest);
          return;
        }
        if (onConflict && latest.id === id) {
          qc.setQueryData<TaskDetail>(["task", id], (detail) => detail && { ...detail, task: latest });
          onConflict(latest);
          return;
        }
      }
      qc.invalidateQueries({ queryKey: ["task", id] });
      qc.invalidateQueries({ queryKey: ["brief"] });
      notify({ color: "danger", title: "Not saved", message: err.message }, "Task was not saved.");
    },
  });
}
