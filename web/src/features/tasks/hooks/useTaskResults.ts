import { useDebouncedValue } from "@mantine/hooks";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { type Indexed, index, rank } from "../../../../../shared/search";
import type { TaskView } from "../../../../../shared/types";
import { api } from "../../../api";
import { isWorkTask } from "../../../app/hooks/presentation";
import type { useTaskFilters } from "./useTaskFilters";

/** How many recent tasks the page holds for instant search. */
const LOADED = 500;

function indexTask(t: TaskView): Indexed {
  return index({ id: t.id, title: t.title, project: t.project, notes: t.notes, source_id: t.source_id });
}

export function useTaskResults({
  workOnly,
  status,
  q,
  hasFilters,
  priorityFilter,
  scopeFilter,
}: ReturnType<typeof useTaskFilters>) {
  const [debounced] = useDebouncedValue(q.trim(), 300);
  // The recent tasks load once per status; typing filters them in the browser, with no round trip.
  const all = useQuery({
    queryKey: ["tasks", "recent", status, workOnly],
    queryFn: () => api.tasks("", status, LOADED, { scope: workOnly ? "work" : "ALL" }),
  });
  const scoped = useMemo(() => (workOnly ? all.data?.tasks.filter(isWorkTask) : all.data?.tasks), [all.data, workOnly]);
  const index = useMemo(() => {
    const map = new Map<string, Indexed>();
    for (const t of scoped ?? []) map.set(t.id, indexTask(t));
    return map;
  }, [scoped]);
  const local = useMemo(
    () => (scoped ? rank(q, scoped, (t) => index.get(t.id) ?? indexTask(t)) : undefined),
    [q, scoped, index],
  );
  // Only when the list was cut off can older tasks be missing, so then the server searches them too.
  const truncated = Boolean(all.data?.next_cursor);
  const needsRemote = truncated && (debounced !== "" || hasFilters);
  const remote = useQuery({
    queryKey: ["tasks", "older", debounced, status, scopeFilter, priorityFilter],
    queryFn: () => api.tasks(debounced, status, 200, { scope: scopeFilter, priority: priorityFilter }),
    enabled: needsRemote,
  });
  const shown = useMemo(() => {
    if (!local) return undefined;
    const seen = new Set(local.map((t) => t.id));
    const base =
      remote.data && needsRemote && debounced === q.trim()
        ? [...local, ...remote.data.tasks.filter((t) => !seen.has(t.id))]
        : local;
    let out = base;
    if (priorityFilter !== "ALL") out = out.filter((t) => (t.priority || "auto") === priorityFilter);
    if (scopeFilter !== "ALL") out = out.filter((t) => t.scope === scopeFilter);
    return out;
  }, [local, remote.data, needsRemote, debounced, q, priorityFilter, scopeFilter]);
  const searchingOlder = needsRemote && (debounced !== q.trim() || remote.isFetching);

  return {
    shown,
    searchingOlder,
    loading: all.isPending,
    error: all.error,
    retry: () => all.refetch(),
    olderError: remote.error && needsRemote && debounced === q.trim(),
    retryOlder: () => remote.refetch(),
  };
}
