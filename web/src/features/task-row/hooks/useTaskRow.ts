import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useRef } from "react";
import type { Priority, TaskView } from "../../../../../shared/types";
import { localDayKey } from "../../../format";
import { useTaskActions } from "./useTaskActions";

export function useTaskRow(task: TaskView) {
  const { status, edit } = useTaskActions();
  const navigate = useNavigate();
  const selected = useRouterState({ select: (state) => state.location.search.id === task.id });
  const element = useRef<HTMLLIElement>(null);
  const qc = useQueryClient();
  const brief = qc.getQueryData<{ today?: string; timezone?: string }>(["brief"]);
  const timezone = brief?.timezone ?? qc.getQueryData<{ timezone?: string }>(["me"])?.timezone;
  const today = brief?.today ?? localDayKey(new Date().toISOString(), timezone);
  const closed = task.status === "completed" || task.status === "cancelled";

  const openDetails = () =>
    navigate({
      to: ".",
      search: (prev) => ({ ...prev, id: task.id }),
      resetScroll: false,
    });

  const changeStatus = async (action: "complete" | "drop" | "reopen") => {
    const row = element.current;
    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-task-id]"));
    const index = row ? rows.indexOf(row) : -1;
    // A successful status change can unmount this row before per-call mutation callbacks run.
    try {
      await status.mutateAsync({ task, action });
    } catch {
      // The mutation reports conflicts and other failures.
    }
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      const target = [...rows.slice(index), ...rows.slice(0, index).reverse()].find(
        (item) => item.isConnected && item.getClientRects().length > 0,
      );
      target?.querySelector<HTMLButtonElement>("[data-task-title]")?.focus();
    });
  };

  const plan = (planned_date: string | null) =>
    edit.mutate({
      id: task.id,
      patch: { revision: task.revision, planned_date },
    });
  const setPriority = (priority: Priority) =>
    edit.mutate({
      id: task.id,
      patch: { revision: task.revision, priority },
    });

  return {
    element,
    selected,
    openDetails,
    closed,
    today,
    timezone,
    plan,
    setPriority,
    pending: status.isPending || edit.isPending,
    planToday: () => plan(today),
    toggle: () => changeStatus(closed ? "reopen" : "complete"),
    drop: () => changeStatus("drop"),
  };
}
