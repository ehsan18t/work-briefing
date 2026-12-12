import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { api } from "../../../api";
import { isWorkTask, useScopeMode } from "../../../app/hooks/presentation";

function visibleButtons() {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("[data-task-title]")).filter(
    (button) => button.getClientRects().length > 0,
  );
}

export function useTaskDrawer(id: string) {
  const workOnly = useScopeMode() === "work";
  const qc = useQueryClient();
  const timezone =
    qc.getQueryData<{ timezone?: string }>(["brief"])?.timezone ??
    qc.getQueryData<{ timezone?: string }>(["me"])?.timezone;
  const query = useQuery({ queryKey: ["task", id], queryFn: () => api.task(id) });
  // Direct links and cached list rows cannot establish that this is a work task.
  const detail = query.data?.task.id === id && (!workOnly || isWorkTask(query.data.task)) ? query.data : undefined;
  const [editing, setEditing] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const edit = () => setEditing(true);
  function finishEdit() {
    setEditing(false);
    requestAnimationFrame(() => editButton.current?.focus({ preventScroll: true }));
  }

  // The route unmounts the open drawer on Back as well as on explicit close.
  useLayoutEffect(() => {
    const buttons = visibleButtons();
    const index = buttons.findIndex((button) => button.closest("[data-task-id]")?.getAttribute("data-task-id") === id);
    const origin = buttons[index] ?? document.activeElement;
    return () => {
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body || document.querySelector('[role="dialog"]')) return;
        const visible = visibleButtons();
        const target =
          origin instanceof HTMLElement && origin !== document.body && origin.getClientRects().length
            ? origin
            : (visible[Math.min(index, visible.length - 1)] ?? document.getElementById("main-content"));
        target?.focus({ preventScroll: true });
      });
    };
  }, [id]);
  return {
    workOnly,
    timezone,
    detail,
    editing,
    editButton,
    edit,
    finishEdit,
    pending: query.isPending,
    error: query.error,
    retry: () => query.refetch(),
  };
}
