import { Alert, Badge, Group, Loader, Paper, SegmentedControl, Select, Stack, TextInput, Title } from "@mantine/core";
import { useDebouncedValue } from "@mantine/hooks";
import { IconSearch } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { type Indexed, index, rank } from "../../../shared/search";
import { PRIORITY_LEVELS, type TaskView } from "../../../shared/types";
import { api } from "../api";
import { TaskRow } from "../components/TaskRow";
import { EmptyState } from "../components/ui";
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
  const [q, setQ] = useState(search.q ?? "");
  const [debounced] = useDebouncedValue(q.trim(), 300);
  const [priorityFilter, setPriorityFilter] = useState<string>("ALL");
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
  const remote = useQuery({
    queryKey: ["tasks", debounced, status],
    queryFn: () => api.tasks(debounced, status),
    enabled: truncated && debounced !== "",
  });
  const shown = useMemo(() => {
    const base =
      !local || !remote.data || debounced !== q.trim()
        ? local
        : [...local, ...remote.data.tasks.filter((t) => !new Set(local.map((x) => x.id)).has(t.id))];
    if (!base) return undefined;
    if (priorityFilter === "ALL") return base;
    return base.filter((t) => (t.priority || "auto") === priorityFilter);
  }, [local, remote.data, debounced, q, priorityFilter]);
  const tasks = { isPending: all.isPending, error: all.error, data: shown && { tasks: shown } };

  return (
    <Stack gap="md" maw={940}>
      <Group justify="space-between" align="center" wrap="wrap">
        <Group gap="xs" align="center">
          <Title order={2}>All tasks</Title>
          {tasks.data && (
            <Badge size="sm" variant="default" className="wb-tabular">
              {tasks.data.tasks.length}
            </Badge>
          )}
        </Group>
      </Group>

      <Paper p="xs" radius="md" className="wb-card">
        <Group wrap="wrap" gap="xs">
          <TextInput
            style={{ flex: 1, minWidth: 220 }}
            size="sm"
            variant="unstyled"
            px="xs"
            leftSection={<IconSearch size={16} stroke={1.8} style={{ color: "var(--wb-text-subtle)" }} />}
            placeholder="Search titles, notes, projects or an ID..."
            value={q}
            onChange={(e) => setQ(e.currentTarget.value)}
          />
          <Select
            size="xs"
            w={135}
            value={priorityFilter}
            onChange={(v) => setPriorityFilter(v || "ALL")}
            data={[
              { value: "ALL", label: "All priorities" },
              ...PRIORITY_LEVELS.map((p) => ({ value: p, label: PRIORITY_META[p]?.label ?? p })),
              { value: "auto", label: "Auto / unset" },
            ]}
          />
          <SegmentedControl
            size="xs"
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
        </Group>
      </Paper>

      {tasks.isPending && <Loader size="sm" />}
      {tasks.error && <Alert color="red">{tasks.error.message}</Alert>}
      {tasks.data &&
        (tasks.data.tasks.length ? (
          <Stack gap={6}>
            {tasks.data.tasks.map((t) => (
              <TaskRow key={t.id} task={t} />
            ))}
          </Stack>
        ) : (
          <EmptyState message="No tasks match your current search and filters." />
        ))}
    </Stack>
  );
}
