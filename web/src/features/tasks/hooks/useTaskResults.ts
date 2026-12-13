import { useDebouncedValue } from "@mantine/hooks";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { type Indexed, index, rank } from "../../../../../shared/search";
import type { TaskView } from "../../../../../shared/types";
import { api } from "../../../api";
import { isWorkTask } from "../../../app/hooks/presentation";
import type { useTaskFilters } from "./useTaskFilters";

/** Page size for recent tasks, also used for instant search. */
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
  const all = useInfiniteQuery({
    queryKey: ["tasks", "recent", status, workOnly],
    initialPageParam: "",
    queryFn: ({ pageParam }) => api.tasks("", status, LOADED, { scope: workOnly ? "work" : "ALL", cursor: pageParam }),
    getNextPageParam: (page) => page.next_cursor,
  });
  const scoped = useMemo(() => {
    const rows = all.data?.pages.flatMap((page) => page.tasks);
    return workOnly ? rows?.filter(isWorkTask) : rows;
  }, [all.data, workOnly]);
  const index = useMemo(() => {
    const map = new Map<string, Indexed>();
    for (const t of scoped ?? []) map.set(t.id, indexTask(t));
    return map;
  }, [scoped]);
  const local = useMemo(
    () => (scoped ? rank(q, scoped, (t) => index.get(t.id) ?? indexTask(t)) : undefined),
    [q, scoped, index],
  );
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
    if (!local) return undefined;
    const seen = new Set<string>();
    let rows = local;
    if (matches) {
      // Keep server ranking, including deep-note hits beyond the local index. Filter-only lists stay recent first.
      const serverRows = matches.pages.flatMap((page) => page.tasks);
      rows = debounced ? serverRows.concat(local) : local.concat(serverRows);
    }
    return rows.filter((t) => {
      if (scopeFilter !== "ALL" && t.scope !== scopeFilter) return false;
      if (priorityFilter !== "ALL" && (t.priority || "auto") !== priorityFilter) return false;
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      return true;
    });
  }, [local, matches, debounced, priorityFilter, scopeFilter]);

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
