import {
  Alert,
  Anchor,
  Badge,
  Button,
  Drawer,
  Group,
  Loader,
  SegmentedControl,
  Select,
  Stack,
  Text,
  Textarea,
  TextInput,
  Timeline,
  Title,
} from "@mantine/core";
import { DatePickerInput } from "@mantine/dates";
import { useForm } from "@mantine/form";
import { useDebouncedValue } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { IconSearch } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { type Indexed, index, rank } from "../../../shared/search";
import { PRIORITY_LEVELS, type Priority, type TaskPatch, type TaskView } from "../../../shared/types";
import { ApiError, api } from "../api";
import { TaskRow, useTaskActions } from "../components/TaskRow";
import { day, PRIORITY_META, when } from "../format";

const route = getRouteApi("/tasks");
/** How many recent tasks the page holds for instant search. */
const LOADED = 500;

function indexTask(t: TaskView): Indexed {
  return index({ id: t.id, title: t.title, project: t.project, notes: t.notes, source_id: t.source_id });
}

type Draft = {
  title: string;
  planned_date: string | null;
  due_date: string | null;
  priority: Priority;
  notes: string;
  project: string;
};

function draftOf(t: TaskView): Draft {
  return {
    title: t.title,
    planned_date: t.planned_date,
    due_date: t.due_date ? t.due_date.slice(0, 10) : null,
    priority: t.priority,
    notes: t.notes,
    project: t.project,
  };
}

function TaskEditor({ task }: { task: TaskView }) {
  const qc = useQueryClient();
  const { status } = useTaskActions();
  const form = useForm<Draft>({ initialValues: draftOf(task) });
  const [conflict, setConflict] = useState<TaskView | null>(null);
  const [base, setBase] = useState(task);

  // A new revision from elsewhere resets the form only when the user has no unsaved draft.
  useEffect(() => {
    if (task.revision !== base.revision && !form.isDirty()) {
      form.setValues(draftOf(task));
      form.resetDirty(draftOf(task));
      setBase(task);
    }
  }, [task, base.revision, form]);

  const save = useMutation({
    mutationFn: (revision: number) => {
      const v = form.getValues();
      const orig = draftOf(base);
      const patch: TaskPatch = { revision };
      if (v.title !== orig.title) patch.title = v.title;
      if (v.planned_date !== orig.planned_date) patch.planned_date = v.planned_date;
      if (v.due_date !== orig.due_date) patch.due_date = v.due_date;
      if (v.priority !== orig.priority) patch.priority = v.priority;
      if (v.notes !== orig.notes) patch.notes = v.notes;
      if (v.project !== orig.project) patch.project = v.project;
      return api.editTask(task.id, patch);
    },
    onSuccess: ({ task: saved }) => {
      setConflict(null);
      setBase(saved);
      form.setValues(draftOf(saved));
      form.resetDirty(draftOf(saved));
      notifications.show({ message: `Saved ${saved.id}` });
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["task", task.id] });
    },
    onError: (err: Error) => {
      if (err instanceof ApiError && err.status === 409 && err.body.task) {
        setConflict(err.body.task as TaskView);
        return;
      }
      notifications.show({ color: "red", title: "Not saved", message: err.message });
    },
  });

  const closed = task.status === "completed" || task.status === "cancelled";
  return (
    <form onSubmit={form.onSubmit(() => save.mutate(base.revision))}>
      <Stack gap="sm">
        {conflict && (
          <Alert color="yellow" title="This task changed elsewhere">
            <Text size="sm">
              Latest: <b>{conflict.title}</b>
              {conflict.planned_date ? ` · planned ${day(conflict.planned_date)}` : ""}
              {conflict.due_date ? ` · due ${day(conflict.due_date)}` : ""} · {conflict.status}
            </Text>
            <Group mt="xs" gap="xs">
              <Button size="xs" onClick={() => save.mutate(conflict.revision)}>
                Save my draft over it
              </Button>
              <Button
                size="xs"
                variant="default"
                onClick={() => {
                  setBase(conflict);
                  form.setValues(draftOf(conflict));
                  form.resetDirty(draftOf(conflict));
                  setConflict(null);
                }}
              >
                Use the latest
              </Button>
            </Group>
          </Alert>
        )}
        <TextInput label="Title" maxLength={300} {...form.getInputProps("title")} />
        {task.source_id && (
          <Text size="xs" c="dimmed">
            {task.personal_title ? "Your title. " : ""}Source: {task.source_id}
          </Text>
        )}
        <Group grow>
          <DatePickerInput
            label="Planned for"
            clearable
            valueFormat="ddd D MMM YYYY"
            {...form.getInputProps("planned_date")}
          />
          <DatePickerInput
            label="Deadline"
            clearable
            valueFormat="ddd D MMM YYYY"
            disabled={task.kind === "rsvp"}
            {...form.getInputProps("due_date")}
          />
        </Group>
        <Group grow>
          <Select
            label="Priority (this app)"
            description={task.source_priority ? `Jira: ${task.source_priority}` : undefined}
            clearable
            placeholder="Auto"
            value={form.values.priority || null}
            onChange={(v) => form.setFieldValue("priority", (v as Priority) ?? "")}
            data={PRIORITY_LEVELS.map((p) => ({ value: p, label: PRIORITY_META[p]?.label ?? p }))}
          />
          <TextInput label="Project" maxLength={80} {...form.getInputProps("project")} />
        </Group>
        <Textarea label="Notes" autosize minRows={2} maxRows={10} maxLength={4000} {...form.getInputProps("notes")} />
        <Group justify="space-between">
          <Button type="submit" loading={save.isPending} disabled={!form.isDirty()}>
            Save
          </Button>
          <Group gap="xs">
            {closed ? (
              <Button variant="default" onClick={() => status.mutate({ task, action: "reopen" })}>
                Reopen
              </Button>
            ) : (
              <>
                <Button color="green" variant="light" onClick={() => status.mutate({ task, action: "complete" })}>
                  Complete
                </Button>
                <Button color="red" variant="subtle" onClick={() => status.mutate({ task, action: "drop" })}>
                  Drop
                </Button>
              </>
            )}
          </Group>
        </Group>
      </Stack>
    </form>
  );
}

function TaskDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const detail = useQuery({ queryKey: ["task", id], queryFn: () => api.task(id) });
  const d = detail.data;
  return (
    <Drawer opened onClose={onClose} position="right" size="lg" title={<Text fw={700}>{id}</Text>}>
      {detail.isPending && <Loader />}
      {detail.error && <Alert color="red">{detail.error.message}</Alert>}
      {d && (
        <Stack gap="lg">
          <Group gap="xs">
            <Badge variant="light">{d.task.status.replace("_", " ")}</Badge>
            {d.task.tier && (
              <Badge variant="light" color="gray">
                {d.task.tier.replace("_", " ")}
              </Badge>
            )}
            {d.task.reason && (
              <Text size="sm" c="dimmed">
                {d.task.reason}
              </Text>
            )}
            {d.task.link && (
              <Anchor size="sm" href={d.task.link} target="_blank" rel="noreferrer">
                Open source
              </Anchor>
            )}
          </Group>
          <TaskEditor key={d.task.id} task={d.task} />
          {d.evidence.length > 0 && (
            <Stack gap="xs">
              <Title order={5}>Evidence</Title>
              {d.evidence.map((e) => (
                <Stack key={e.source} gap={2}>
                  <Group gap={6}>
                    <Badge size="xs" variant="outline">
                      {e.type}
                    </Badge>
                    {e.link ? (
                      <Anchor size="sm" href={e.link} target="_blank" rel="noreferrer">
                        {e.title || e.source}
                      </Anchor>
                    ) : (
                      <Text size="sm">{e.title || e.source}</Text>
                    )}
                    <Text size="xs" c="dimmed">
                      {[e.who, when(e.when)].filter(Boolean).join(" · ")}
                    </Text>
                  </Group>
                  {e.excerpt && (
                    <Text size="xs" c="dimmed" lineClamp={3}>
                      {e.excerpt}
                    </Text>
                  )}
                </Stack>
              ))}
            </Stack>
          )}
          {d.history.length > 0 && (
            <Stack gap="xs">
              <Title order={5}>History</Title>
              <Timeline bulletSize={12} lineWidth={2}>
                {d.history.map((h) => (
                  <Timeline.Item key={`${h.at}-${h.action}`} title={`${h.action} by ${h.actor}`}>
                    <Text size="xs" c="dimmed">
                      {when(h.at)}
                      {Object.keys(h.changes).length
                        ? ` · ${Object.entries(h.changes)
                            .map(([k, v]) => `${k}: ${v === null ? "cleared" : String(v)}`)
                            .join(", ")}`
                        : ""}
                    </Text>
                  </Timeline.Item>
                ))}
              </Timeline>
            </Stack>
          )}
          <Text size="xs" c="dimmed">
            Created {when(d.task.created_at)}
            {d.task.created_by ? ` on the ${d.task.created_by === "bot" ? "bot" : "website"}` : ""} · revision{" "}
            {d.task.revision}
          </Text>
        </Stack>
      )}
    </Drawer>
  );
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
    <Stack gap="md" maw={900}>
      <Title order={2}>All tasks</Title>
      <Group wrap="wrap">
        <TextInput
          style={{ flex: 1, minWidth: 220 }}
          leftSection={<IconSearch size={16} />}
          placeholder="Search titles, notes, projects or an ID (typos are fine)"
          value={q}
          onChange={(e) => setQ(e.currentTarget.value)}
        />
        <Select
          w={140}
          value={priorityFilter}
          onChange={(v) => setPriorityFilter(v || "ALL")}
          data={[
            { value: "ALL", label: "All priorities" },
            ...PRIORITY_LEVELS.map((p) => ({ value: p, label: PRIORITY_META[p]?.label ?? p })),
            { value: "auto", label: "Auto / unset" },
          ]}
        />
        <SegmentedControl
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
      {tasks.isPending && <Loader />}
      {tasks.error && <Alert color="red">{tasks.error.message}</Alert>}
      {tasks.data && (
        <Stack gap="xs">
          <Text size="sm" c="dimmed">
            {tasks.data.tasks.length} task{tasks.data.tasks.length === 1 ? "" : "s"}
          </Text>
          {tasks.data.tasks.map((t) => (
            <TaskRow key={t.id} task={t} />
          ))}
        </Stack>
      )}
      {search.id && (
        <TaskDrawer
          id={search.id}
          onClose={() =>
            navigate({
              to: "/tasks",
              search: (s) => {
                const { id: _id, ...rest } = s;
                return rest;
              },
            })
          }
        />
      )}
    </Stack>
  );
}
