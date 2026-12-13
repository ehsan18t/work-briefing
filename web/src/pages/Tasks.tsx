import { Alert, Button, Loader, SegmentedControl, Select, Text } from "@mantine/core";
import { IconFilter } from "@tabler/icons-react";
import { PRIORITY_LEVELS } from "../../../shared/types";
import { EmptyState } from "../components/EmptyState";
import { TaskRow } from "../components/TaskRow";
import { ListFilters } from "../design-system/composites/layout/ListFilters";
import { LoadError } from "../design-system/composites/layout/LoadError";
import { PageHeader } from "../design-system/composites/layout/PageHeader";
import { SearchInput } from "../design-system/primitives/SearchInput";
import { useTaskFilters } from "../features/tasks/hooks/useTaskFilters";
import { useTaskResults } from "../features/tasks/hooks/useTaskResults";
import { PRIORITY_META } from "../format";

export function Tasks() {
  const filters = useTaskFilters();
  const {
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
  } = filters;
  const {
    shown,
    searchingOlder,
    loading,
    error,
    retry,
    olderError,
    retryOlder,
    hasMore,
    loadingMore,
    moreError,
    canLoadMore,
    loadMore,
  } = useTaskResults(filters);
  const statusLabel = { active: "open ", closed: "closed ", all: "" }[status];
  const count = shown ? `${shown.length} ${statusLabel}task${shown.length === 1 ? "" : "s"} loaded` : "Tasks";
  return (
    <div className="wb-page wb-all-tasks">
      <PageHeader title="All tasks" />
      <ListFilters
        title="Task filters"
        summary={searchingOlder ? "Searching older tasks…" : count}
        active={filters.activeCount}
        onReset={filters.resetFilters}
        focusSearch={filters.focusSearch}
      >
        <div className="wb-task-toolbar">
          <SearchInput
            id="task-search"
            ref={searchInput}
            data-autofocus={filters.focusSearch || undefined}
            aria-label="Search tasks"
            className="wb-task-search"
            placeholder="Search tasks, notes or IDs"
            value={q}
            onChange={setQ}
          />
          {!workOnly && (
            <Select
              aria-label="Filter by scope"
              value={scopeFilter}
              onChange={(v) => setScopeFilter(v || "ALL")}
              data={[
                { value: "ALL", label: "All scopes" },
                { value: "work", label: "Work" },
                { value: "personal", label: "Personal" },
              ]}
            />
          )}
          <Select
            aria-label="Filter by priority"
            leftSection={<IconFilter size={16} stroke={1.8} />}
            value={priorityFilter}
            onChange={(v) => setPriorityFilter(v || "ALL")}
            data={[
              { value: "ALL", label: "All priorities" },
              ...PRIORITY_LEVELS.map((p) => ({ value: p, label: PRIORITY_META[p]?.label ?? p })),
              { value: "auto", label: "Auto / unset" },
            ]}
          />
          <SegmentedControl
            className="wb-task-status"
            aria-label="Task status"
            size="sm"
            value={status}
            onChange={setStatus}
            data={[
              { value: "active", label: "Open" },
              { value: "closed", label: "Closed" },
              { value: "all", label: "All" },
            ]}
          />
        </div>
      </ListFilters>
      {loading && (
        <div className="wb-loading" role="status">
          <Loader size="sm" /> Loading tasks…
        </div>
      )}
      {error && (
        <LoadError
          title="Tasks unavailable"
          message={workOnly ? "Could not load work tasks." : error.message}
          onRetry={retry}
        />
      )}
      {shown && (
        <section className="wb-inbox" aria-label="Task results" aria-busy={searchingOlder || loadingMore}>
          <Text size="sm" c="dimmed" role="status" visibleFrom="sm" className="wb-results-count wb-tabular">
            {count}
            {searchingOlder ? " · Searching older tasks…" : ""}
          </Text>
          {olderError && (
            <Alert color="warning" title="Older tasks could not be searched" mb="sm">
              <Button variant="light" color="warning" onClick={retryOlder}>
                Try again
              </Button>
            </Alert>
          )}
          {shown.length > 0 ? (
            <ul className="wb-row-list">
              {shown.map((t) => (
                <TaskRow key={t.id} task={t} />
              ))}
            </ul>
          ) : (
            !searchingOlder &&
            !olderError &&
            !hasMore &&
            !error && (
              <EmptyState
                message={
                  q.trim() || hasFilters
                    ? "No tasks match your search and filters."
                    : status === "closed"
                      ? "No closed tasks yet."
                      : status === "active"
                        ? "No open tasks."
                        : "No tasks yet."
                }
                action={
                  q.trim() || hasFilters ? (
                    <Button variant="light" onClick={clearFilters}>
                      Clear search and filters
                    </Button>
                  ) : undefined
                }
              />
            )
          )}
          {moreError && (
            <Alert color="warning" title="Could not load more tasks" mt="sm">
              Your loaded tasks are still here. Try again.
            </Alert>
          )}
          {hasMore && (
            <Button mt="sm" variant="light" onClick={loadMore} disabled={!canLoadMore} loading={loadingMore}>
              {loadingMore ? "Loading more tasks…" : moreError ? "Retry loading more tasks" : "Load more tasks"}
            </Button>
          )}
        </section>
      )}
    </div>
  );
}
