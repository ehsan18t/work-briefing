import {
  Alert,
  Anchor,
  Badge,
  Button,
  CloseButton,
  Drawer,
  Group,
  Loader,
  Paper,
  Select,
  SimpleGrid,
  Stack,
  Text,
  Textarea,
  TextInput,
  Timeline,
  Title,
} from "@mantine/core";
import { DatePickerInput } from "@mantine/dates";
import { useForm } from "@mantine/form";
import { useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { IconCheck, IconEdit, IconExternalLink } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { PRIORITY_LEVELS, type Priority, type TaskDetail, type TaskPatch, type TaskView } from "../../../shared/types";
import { ApiError, api } from "../api";
import { day, PRIORITY_META, when } from "../format";
import { useTaskActions } from "./TaskRow";
import { SectionHeader } from "./ui";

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

function TaskEditor({ task, onDone }: { task: TaskView; onDone: () => void }) {
  const qc = useQueryClient();
  const form = useForm<Draft>({ initialValues: draftOf(task) });
  const [conflict, setConflict] = useState<TaskView | null>(null);
  const [base, setBase] = useState(task);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);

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
      qc.setQueryData<TaskDetail>(["task", task.id], (detail) => detail && { ...detail, task: saved });
      notifications.show({ message: `Saved ${saved.id}` });
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["task", task.id] });
      onDone();
    },
    onError: (err: Error) => {
      if (err instanceof ApiError && err.status === 409 && err.body.task) {
        setConflict(err.body.task as TaskView);
        return;
      }
      notifications.show({ color: "red", title: "Not saved", message: err.message });
    },
  });

  return (
    <>
      <div className="wb-task-drawer-body">
        <Title order={2} className="wb-drawer-title" mb="md" tabIndex={-1} ref={heading}>
          Edit task
        </Title>
        <form id="task-edit-form" onSubmit={form.onSubmit(() => save.mutate(base.revision))}>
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
            <Textarea label="Title" autosize minRows={2} maxRows={6} maxLength={300} {...form.getInputProps("title")} />
            {task.source_id && (
              <Text size="xs" c="dimmed" className="wb-mono">
                {task.personal_title ? "Your title · " : ""}Source: {task.source_id}
              </Text>
            )}
            <SimpleGrid className="wb-drawer-fields" cols={2} spacing="sm">
              <DatePickerInput
                label="Planned for"
                clearable
                placeholder="Set date"
                valueFormat="D MMM YYYY"
                {...form.getInputProps("planned_date")}
              />
              <DatePickerInput
                label="Deadline"
                clearable
                placeholder={task.kind === "rsvp" ? "Set by Calendar" : "Set date"}
                valueFormat="D MMM YYYY"
                disabled={task.kind === "rsvp"}
                {...form.getInputProps("due_date")}
              />
            </SimpleGrid>
            <SimpleGrid className="wb-drawer-fields" cols={2} spacing="sm">
              <Select
                label="Priority"
                description={task.source_priority ? `Jira: ${task.source_priority}` : undefined}
                clearable
                placeholder="Auto"
                value={form.values.priority || null}
                onChange={(v) => form.setFieldValue("priority", (v as Priority) ?? "")}
                data={PRIORITY_LEVELS.map((p) => ({ value: p, label: PRIORITY_META[p]?.label ?? p }))}
              />
              <TextInput label="Project" maxLength={80} {...form.getInputProps("project")} />
            </SimpleGrid>
            <Textarea
              label="Notes"
              autosize
              minRows={3}
              maxRows={10}
              maxLength={4000}
              {...form.getInputProps("notes")}
            />
          </Stack>
        </form>
      </div>
      <div className="wb-drawer-actions">
        <Button variant="default" onClick={onDone} disabled={save.isPending}>
          Cancel
        </Button>
        <Button type="submit" form="task-edit-form" loading={save.isPending} disabled={!form.isDirty()}>
          Save changes
        </Button>
      </div>
    </>
  );
}

function TaskReadView({
  detail: d,
  onEdit,
  editButton,
}: {
  detail: TaskDetail;
  onEdit: () => void;
  editButton: React.Ref<HTMLButtonElement>;
}) {
  const { task } = d;
  const { status } = useTaskActions();
  const closed = task.status === "completed" || task.status === "cancelled";
  const fields = [
    { label: "Planned for", value: task.planned_date ? day(task.planned_date) : "Unscheduled" },
    { label: "Deadline", value: task.due_date ? day(task.due_date) : "None set" },
    { label: "Priority", value: PRIORITY_META[task.priority]?.label ?? "Auto" },
    { label: "Project", value: task.project || "General" },
  ];
  return (
    <>
      <div className="wb-task-drawer-body">
        <Stack gap="lg">
          <div className="wb-drawer-summary">
            <Title order={2} className="wb-drawer-title">
              {task.title}
            </Title>
            {(task.tier || task.reason) && (
              <Group gap="xs">
                {task.tier && (
                  <Badge variant="default" size="sm">
                    {task.tier.replaceAll("_", " ")}
                  </Badge>
                )}
                {task.reason && (
                  <Text size="sm" c={task.overdue ? "red" : "dimmed"}>
                    {task.reason}
                  </Text>
                )}
              </Group>
            )}
            {task.link && (
              <Anchor
                className="wb-inline-link wb-drawer-source"
                component="a"
                href={task.link}
                target="_blank"
                rel="noreferrer"
              >
                Open source <IconExternalLink size={15} stroke={1.8} />
              </Anchor>
            )}
          </div>
          <dl className="wb-drawer-fields wb-drawer-facts">
            {fields.map(({ label, value }) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
            {task.source_priority && (
              <div>
                <dt>Jira priority</dt>
                <dd>{task.source_priority}</dd>
              </div>
            )}
          </dl>
          {task.notes && (
            <Stack gap={6}>
              <SectionHeader title="Notes" />
              <Text size="sm" className="wb-drawer-notes">
                {task.notes}
              </Text>
            </Stack>
          )}

          {d.evidence.length > 0 && (
            <Stack gap="xs">
              <SectionHeader title="Evidence" count={d.evidence.length} />
              {d.evidence.map((e) => (
                <Paper key={e.source} p="sm" radius="md" className="wb-evidence">
                  <Stack gap={4}>
                    <Group gap={6} wrap="wrap">
                      <Badge size="xs" variant="default">
                        {e.type}
                      </Badge>
                      {e.link ? (
                        <Anchor size="sm" fw={600} className="wb-wrap" href={e.link} target="_blank" rel="noreferrer">
                          {e.title || e.source}
                        </Anchor>
                      ) : (
                        <Text size="sm" fw={500}>
                          {e.title || e.source}
                        </Text>
                      )}
                    </Group>
                    {(e.who || e.when) && (
                      <Text size="xs" c="dimmed" className="wb-tabular">
                        {[e.who, when(e.when)].filter(Boolean).join(" · ")}
                      </Text>
                    )}
                    {e.excerpt && (
                      <Text size="xs" c="dimmed" lineClamp={3} lh={1.5}>
                        {e.excerpt}
                      </Text>
                    )}
                  </Stack>
                </Paper>
              ))}
            </Stack>
          )}

          {d.history.length > 0 && (
            <Stack gap="xs">
              <SectionHeader title="History" count={d.history.length} />
              <Timeline bulletSize={10} lineWidth={2}>
                {d.history.map((h) => (
                  <Timeline.Item
                    key={`${h.at}-${h.action}`}
                    title={
                      <Text size="sm" fw={500}>
                        {h.action} by {h.actor}
                      </Text>
                    }
                  >
                    <Text size="xs" c="dimmed" className="wb-tabular">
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

          <Text size="xs" c="dimmed" className="wb-tabular">
            Created {when(d.task.created_at)}
            {d.task.created_by ? ` on the ${d.task.created_by === "bot" ? "bot" : "website"}` : ""} · rev{" "}
            {d.task.revision}
          </Text>
        </Stack>
      </div>
      <div className="wb-drawer-actions">
        {!closed && (
          <Button
            className="wb-drawer-drop"
            color="red"
            variant="subtle"
            onClick={() => status.mutate({ task, action: "drop" })}
            disabled={status.isPending}
          >
            Drop
          </Button>
        )}
        <Button variant="default" ref={editButton} leftSection={<IconEdit size={16} stroke={1.8} />} onClick={onEdit}>
          Edit task
        </Button>
        <Button
          leftSection={closed ? null : <IconCheck size={17} stroke={2} />}
          loading={status.isPending}
          onClick={() => status.mutate({ task, action: closed ? "reopen" : "complete" })}
        >
          {closed ? "Reopen" : "Complete"}
        </Button>
      </div>
    </>
  );
}

export function TaskDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const detail = useQuery({ queryKey: ["task", id], queryFn: () => api.task(id) });
  const d = detail.data;

  const [editingIn, setEditingIn] = useState<"inspector" | "drawer" | null>(null);
  const wide = useMediaQuery("(min-width: 70em)", false, { getInitialValueInEffect: false });
  const inline = editingIn ? editingIn === "inspector" : wide;
  const editButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const trigger = useRef<Element | null>(null);

  useEffect(() => {
    if (inline) {
      trigger.current = document.activeElement;
      closeButton.current?.focus({ preventScroll: true });
    }
  }, [inline]);

  const closeInspector = () => {
    onClose();
    const previous = trigger.current;
    if (previous instanceof HTMLElement) requestAnimationFrame(() => previous.focus({ preventScroll: true }));
  };
  const caption = (
    <Group gap="xs">
      <Text fw={650}>Task details</Text>
      <Text size="xs" c="dimmed" className="wb-mono">
        {id}
      </Text>
      {d && (
        <Badge size="xs" variant={d.task.status === "completed" ? "light" : "default"} color="teal">
          {d.task.status.replaceAll("_", " ")}
        </Badge>
      )}
    </Group>
  );
  const content = d ? (
    editingIn ? (
      <TaskEditor
        task={d.task}
        onDone={() => {
          setEditingIn(null);
          requestAnimationFrame(() => editButton.current?.focus({ preventScroll: true }));
        }}
      />
    ) : (
      <TaskReadView detail={d} editButton={editButton} onEdit={() => setEditingIn(inline ? "inspector" : "drawer")} />
    )
  ) : (
    <div className="wb-task-drawer-body">
      {detail.isPending && <Loader size="sm" role="status" aria-label="Loading task details" />}
      {detail.error && (
        <Alert color="red" title="Task unavailable">
          {detail.error.message}
          <Button variant="light" color="red" size="xs" mt="xs" onClick={() => detail.refetch()}>
            Try again
          </Button>
        </Alert>
      )}
    </div>
  );

  if (inline)
    return (
      <aside
        className="wb-task-drawer wb-task-inspector"
        aria-label={`Task details ${id}`}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !editingIn) closeInspector();
        }}
      >
        <header className="wb-task-drawer-header">
          {caption}
          <CloseButton ref={closeButton} onClick={closeInspector} aria-label="Close task details" />
        </header>
        {content}
      </aside>
    );

  return (
    <Drawer.Root
      opened
      onClose={onClose}
      position="right"
      size="min(100%, 35rem)"
      classNames={{ content: "wb-task-drawer", header: "wb-task-drawer-header" }}
    >
      <Drawer.Overlay backgroundOpacity={0.42} />
      <Drawer.Content>
        <Drawer.Header>
          <Drawer.Title>{caption}</Drawer.Title>
          <Drawer.CloseButton aria-label="Close task details" />
        </Drawer.Header>
        {content}
      </Drawer.Content>
    </Drawer.Root>
  );
}
