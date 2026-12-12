import { getRouteApi, useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useScopeMode } from "../../../app/hooks/presentation";

const route = getRouteApi("/tasks");
export function useTaskFilters() {
  const workOnly = useScopeMode() === "work";
  const search = route.useSearch();
  const routeQuery = workOnly ? "" : (search.q ?? "");
  const navigate = useNavigate();
  const hash = useRouterState({ select: (state) => state.location.hash });
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (hash === "task-search") searchInput.current?.focus({ preventScroll: true });
  }, [hash]);
  const [q, setQ] = useState(routeQuery);
  useEffect(() => {
    setQ(routeQuery);
  }, [routeQuery]);
  const [priorityFilter, setPriorityFilter] = useState<string>("ALL");
  const [scopeChoice, setScopeFilter] = useState<string>("ALL");
  const scopeFilter = workOnly ? "work" : scopeChoice;
  const status = search.status ?? "active";

  const hasFilters = (!workOnly && scopeFilter !== "ALL") || priorityFilter !== "ALL";
  function setStatus(status: string) {
    if (status === "active" || status === "closed" || status === "all")
      void navigate({ to: "/tasks", search: (s) => ({ ...s, status }) });
  }
  function clearFilters() {
    setQ("");
    setPriorityFilter("ALL");
    setScopeFilter("ALL");
  }
  function resetFilters() {
    clearFilters();
    if (status !== "active") setStatus("active");
  }
  return {
    focusSearch: hash === "task-search",
    activeCount: [q.trim(), priorityFilter !== "ALL", scopeFilter !== "ALL" && !workOnly, status !== "active"].filter(
      Boolean,
    ).length,
    resetFilters,
    workOnly,
    searchInput,
    q,
    setQ,
    priorityFilter,
    setPriorityFilter,
    scopeFilter,
    setScopeFilter,
    status,
    setStatus,
    hasFilters,
    clearFilters,
  };
}
