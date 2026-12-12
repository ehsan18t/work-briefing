import { useNavigate, useSearch } from "@tanstack/react-router";
import { useMemo, useRef } from "react";
import type { Brief, TaskView } from "../../../../../shared/types";
import { useScopeMode } from "../../../app/hooks/presentation";
import { rankTasks } from "../utils/tasks";
import { useBriefFilters } from "./useBriefFilters";

export function useBriefViews(b: Brief, tasks: TaskView[]) {
  const scopeMode = useScopeMode();
  const workOnly = scopeMode === "work";
  const navigate = useNavigate({ from: "/" });
  const { tab = "focus", ...otherSearch } = useSearch({ from: "/" });
  const effectiveTab = workOnly && (tab === "personal" || tab === "fyi") ? "focus" : tab;
  const selector = useRef<HTMLButtonElement>(null);
  const setTab = (next: string) =>
    navigate({
      search: next === "focus" ? otherSearch : { ...otherSearch, tab: next },
      replace: true,
      resetScroll: false,
    });
  const openReviews = () => {
    void setTab("reviews");
    selector.current?.focus({ preventScroll: true });
  };

  const filters = useBriefFilters(tasks, effectiveTab, scopeMode);
  const buckets = useMemo(
    () => rankTasks(tasks, b, filters.project, filters.priority, scopeMode === "personal"),
    [tasks, b, filters.project, filters.priority, scopeMode],
  );
  const personalNotes = scopeMode === "work" ? [] : (b.personal_notes ?? []);
  const waitingAndFyiCount = !workOnly
    ? b.waiting_on_others.length + b.notes.info.length + b.notes.announcement.length + b.notes.learning.length
    : 0;

  const focusTab = {
    id: "focus",
    label: "Focus",
    count: buckets.focusAll.length,
  };
  const tabs = [
    focusTab,
    ...(scopeMode !== "work"
      ? [
          {
            id: "personal",
            label: "Personal",
            count: buckets.personalTasks.length + personalNotes.length,
          },
        ]
      : []),
    { id: "direct", label: "Direct asks", count: buckets.directAsks.length },
    { id: "reviews", label: "PR reviews", count: buckets.prReviews.length },
    { id: "tracked", label: "Jira & my PRs", count: buckets.trackedWork.length },
    { id: "later", label: "Later & stale", count: buckets.laterAndStale.length },
    ...(!workOnly ? [{ id: "fyi", label: "Waiting & FYI", count: waitingAndFyiCount }] : []),
  ];
  const currentView = tabs.find(({ id }) => id === effectiveTab) ?? focusTab;

  return { currentView, selector, tabs, setTab, openReviews, filters, buckets, workOnly, waitingAndFyiCount };
}
