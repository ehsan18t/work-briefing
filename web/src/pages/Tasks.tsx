import { Alert, Button, CloseButton, Loader, SegmentedControl, Select, Text, TextInput } from "@mantine/core";
import { useDebouncedValue } from "@mantine/hooks";
import { IconFilter, IconSearch } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { type Indexed, index, rank } from "../../../shared/search";
import { PRIORITY_LEVELS, type TaskView } from "../../../shared/types";
import { api } from "../api";
import { TaskRow } from "../components/TaskRow";
import { EmptyState, PageHeader } from "../components/ui";
import { PRIORITY_META } from "../format";

const route = getRouteApi("/tasks");
/** How many recent tasks the page holds for instant search. */
const LOADED = 500;

function indexTask(t: TaskView): Indexed {
  return index({ id: t.id, title: t.title, project: t.project, notes: t.notes, source_id: t.source_id });
}

export function TasksPage() {
  const search = route.useSearch();
  const navigate = useNavigate();
  const hash = useRouterState({ select: (state) => state.location.hash });
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (hash === "task-search") searchInput.current?.focus({ preventScroll: true });
  }, [hash]);
  const [q, setQ] = useState(search.q ?? "");
  useEffect(() => {
    setQ(search.q ?? "");
  }, [search.q]);
  const [debounced] = useDebouncedValue(q.trim(), 300);
  const [priorityFilter, setPriorityFilter] = useState<string>("ALL");
  const [scopeFilter, setScopeFilter] = useState<string>("ALL");
  const status = search.status ?? "active";
  // The recent tasks load once per status; typing filters them in the browser, with no round trip.
  const all = useQuery({ queryKey: ["tasks", "", status], queryFn: () => api.tasks("", status, LOADED) });
  const index = useMemo(() => {
    const map = new Map<string, Indexed>();
    for (const t of all.data?.tasks ?? []) map.set(t.id, indexTask(t));
    return map;
  }, [all.data]);
  const local = useMemo(
    () => (all.data ? rank(q, all.data.tasks, (t) => index.get(t.id) ?? indexTask(t)) : undefined),
    [q, all.data, index],
  );
  // Only when the list was cut off can older tasks be missing, so then the server searches them too.
  const truncated = Boolean(all.data?.next_cursor);
  const needsRemote = truncated && (debounced !== "" || scopeFilter !== "ALL" || priorityFilter !== "ALL");
  const remote = useQuery({
    queryKey: ["tasks", debounced, status, scopeFilter, priorityFilter],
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

  return (
    <div className="wb-page wb-all-tasks">
      <PageHeader title="All tasks" />
      <div className="wb-task-toolbar">
        <TextInput
          id="task-search"
          ref={searchInput}
          type="search"
          aria-label="Search tasks"
          className="wb-task-search"
          leftSection={<IconSearch size={18} stroke={1.8} />}
          placeholder="Search titles, notes, projects, or task IDs"
          rightSection={q ? <CloseButton aria-label="Clear search" onClick={() => setQ("")} /> : null}
          value={q}
          onChange={(e) => setQ(e.currentTarget.value)}
        />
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
          aria-label="Task status"
          size="sm"
          value={status}
          onChange={(v) =>
            navigate({ to: "/tasks", search: (s) => ({ ...s, status: v as "active" | "closed" | "all" }) })
          }
          data={[
            { value: "active", label: "Open" },
            { value: "closed", label: "Closed" },
            { value: "all", label: "All" },
          ]}
        />
      </div>

      {all.isPending && (
        <div className="wb-loading" role="status">
          <Loader size="sm" /> Loading tasks…
        </div>
      )}
      {all.error && (
        <Alert color="red" title="Tasks unavailable">
          <Text size="sm">{all.error.message}</Text>
          <Button variant="light" color="red" size="xs" mt="xs" onClick={() => all.refetch()}>
            Try again
          </Button>
        </Alert>
      )}
      {shown && (
        <section className="wb-inbox" aria-label="Task results" aria-busy={searchingOlder}>
          <Text size="sm" c="dimmed" role="status" className="wb-results-count wb-tabular">
            {shown.length} {shown.length === 1 ? "task" : "tasks"}
            {searchingOlder ? " · Searching older tasks…" : ""}
          </Text>
          {remote.error && needsRemote && debounced === q.trim() && (
            <Alert color="yellow" title="Older tasks could not be searched" mb="sm">
              <Button variant="light" color="yellow" size="xs" onClick={() => remote.refetch()}>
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
            !searchingOlder && (
              <EmptyState
                message={
                  q.trim() || priorityFilter !== "ALL" || scopeFilter !== "ALL"
                    ? "No tasks match your search and filters."
                    : status === "closed"
                      ? "No closed tasks yet."
                      : status === "active"
                        ? "No open tasks."
                        : "No tasks yet."
                }
                action={
                  q.trim() || priorityFilter !== "ALL" || scopeFilter !== "ALL" ? (
                    <Button
                      size="xs"
                      variant="light"
                      onClick={() => {
                        setQ("");
                        setPriorityFilter("ALL");
                        setScopeFilter("ALL");
                      }}
                    >
                      Clear search and filters
                    </Button>
                  ) : undefined
                }
              />
            )
          )}
        </section>
      )}
    </div>
  );
}
