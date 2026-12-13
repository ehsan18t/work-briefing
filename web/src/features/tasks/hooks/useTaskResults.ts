import { useDebouncedValue } from "@mantine/hooks";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { index, rank } from "../../../../../shared/search";
import type { TaskView } from "../../../../../shared/types";
import { api } from "../../../api";
import { isWorkTask } from "../../../app/hooks/presentation";
import type { useTaskFilters } from "./useTaskFilters";

/** Page size for recent tasks, also used for instant search. */
const LOADED = 500;

// Replacing a Map value keeps its first position, even when pages overlap.
function newestById(tasks: TaskView[]) {
  const rows = new Map<string, TaskView>();
  for (const task of tasks) {
    const current = rows.get(task.id);
    if (!current || task.revision > current.revision) rows.set(task.id, task);
  }
  return rows;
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
  const all = useInfiniteQuery({
    queryKey: ["tasks", "recent", status, workOnly],
    initialPageParam: "",
    queryFn: ({ pageParam }) => api.tasks("", status, LOADED, { scope: workOnly ? "work" : "ALL", cursor: pageParam }),
    getNextPageParam: (page) => page.next_cursor,
  });
  const recent = useMemo(() => all.data && newestById(all.data.pages.flatMap((page) => page.tasks)), [all.data]);
  const indexed = useMemo(() => {
    if (!recent) return undefined;
    const tasks = Array.from(recent.values());
    return (workOnly ? tasks.filter(isWorkTask) : tasks).map((task) => ({ task, doc: index(task) }));
  }, [recent, workOnly]);
  const local = useMemo(() => indexed && rank(q, indexed, (row) => row.doc).map((row) => row.task), [q, indexed]);
  // Keep the server search available even after paging through the recent list.
  const needsRemote = Boolean(all.data?.pages[0]?.next_cursor) && (q.trim() !== "" || hasFilters);
  const ready = debounced === q.trim();
  const remote = useInfiniteQuery({
    queryKey: ["tasks", "older", debounced, status, scopeFilter, priorityFilter, workOnly],
    initialPageParam: "",
    queryFn: ({ pageParam }) =>
      api.tasks(debounced, status, 200, { scope: scopeFilter, priority: priorityFilter, cursor: pageParam }),
    getNextPageParam: (page) => page.next_cursor,
    enabled: needsRemote && ready,
  });
  const matches = needsRemote && ready ? remote.data : undefined;
  const shown = useMemo(() => {
    if (!local || !recent) return undefined;
    let rows = local;
    if (matches) {
      // Server hits include deep notes. Filter-only lists stay recent first.
      const server = matches.pages.flatMap((page) => page.tasks);
      rows = Array.from(newestById(debounced ? server.concat(local) : local.concat(server)).values());
    }
    return rows.filter((t) => {
      // A newer recent revision that didn't match must still veto a stale server hit.
      const latest = recent.get(t.id);
      if (latest && latest.revision > t.revision) return false;
      if (workOnly && !isWorkTask(t)) return false;
      if (scopeFilter !== "ALL" && t.scope !== scopeFilter) return false;
      return priorityFilter === "ALL" || (t.priority || "auto") === priorityFilter;
    });
  }, [recent, local, matches, debounced, workOnly, priorityFilter, scopeFilter]);

  const source = needsRemote ? remote : all;
  const hasMore = (!needsRemote || ready) && source.hasNextPage;
  return {
    shown,
    searchingOlder: needsRemote && (!ready || remote.isPending || remote.isRefetching),
    loading: all.isPending,
    error: all.isFetchNextPageError ? null : all.error,
    retry: () => all.refetch(),
    olderError: needsRemote && ready && remote.isError && !remote.isFetchNextPageError,
    retryOlder: () => remote.refetch(),
    hasMore,
    loadingMore: hasMore && source.isFetchingNextPage,
    moreError: hasMore && source.isFetchNextPageError,
    canLoadMore: hasMore && !source.isFetching,
    loadMore: () => source.fetchNextPage({ cancelRefetch: false }),
  };
}
