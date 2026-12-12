import { type ChangeEvent, type SubmitEvent, useState } from "react";
import { parseChecklist } from "../../../../../shared/checklist";
import type { TaskView } from "../../../../../shared/types";
import { useTaskActions } from "../../task-row/hooks/useTaskActions";
import { useTaskPatch } from "./useTaskPatch";

export function useTaskDetails(task: TaskView, onClose: () => void) {
  const { status } = useTaskActions();
  const patch = useTaskPatch(task.id);
  const pending = status.isPending || patch.isPending;
  const closed = task.status === "completed" || task.status === "cancelled";
  const [item, setItem] = useState("");
  const items = parseChecklist(task.notes);
  const lines = new Set(items.map((entry) => entry.lineIndex));
  const notes = task.notes
    .split(/\r?\n/)
    .filter((_, index) => !lines.has(index))
    .join("\n")
    .trim();
  function add(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!item.trim() || pending) return;
    patch.mutate({ revision: task.revision, add_checklist_items: [item.trim()] }, { onSuccess: () => setItem("") });
  }
  const toggle =
    (index: number) =>
    ({ currentTarget }: ChangeEvent<HTMLInputElement>) =>
      patch.mutate({
        revision: task.revision,
        toggle_checklist_items: [{ item: index, checked: currentTarget.checked }],
      });
  const drop = () => status.mutate({ task, action: "drop" }, { onSuccess: onClose });
  const changeStatus = () => status.mutate({ task, action: closed ? "reopen" : "complete" }, { onSuccess: onClose });
  return {
    closed,
    pending,
    items,
    notes,
    item,
    changeItem: (event: ChangeEvent<HTMLInputElement>) => setItem(event.currentTarget.value),
    add,
    toggle,
    drop,
    changeStatus,
    action: status.isPending ? status.variables.action : null,
  };
}
