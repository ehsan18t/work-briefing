import {
  Alert,
  Anchor,
  Badge,
  Button,
  Checkbox,
  CloseButton,
  Drawer,
  Group,
  Loader,
  Paper,
  SegmentedControl,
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
import { IconCheck, IconEdit, IconExternalLink, IconPlus } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { parseChecklist } from "../../../shared/checklist";
import {
  PRIORITY_LEVELS,
  type Priority,
  REPEAT_RULES,
  type RepeatRule,
  type TaskDetail,
  type TaskPatch,
  type TaskScope,
  type TaskView,
} from "../../../shared/types";
import { ApiError, api } from "../api";
import { day, localDayKey, PRIORITY_META, REPEAT_LABEL, when } from "../format";
import { isWorkTask, useScopeMode, useTaskNotice } from "../presentation";
import { useTaskActions } from "./TaskRow";
import { SectionHeader } from "./ui";

type Draft = {
  title: string;
  planned_date: string | null;
  due_date: string | null;
  priority: Priority;
  scope: TaskScope;
  repeat_rule: RepeatRule;
  notes: string;
  project: string;
};

function draftOf(t: TaskView, tz?: string): Draft {
  return {
    title: t.title,
    planned_date: t.planned_date,
    due_date: t.due_date ? localDayKey(t.due_date, tz) : null,
    priority: t.priority,
    scope: t.scope,
    repeat_rule: t.repeat_rule,
    notes: t.notes,
    project: t.project,
  };
}

function TaskChecklist({ task }: { task: TaskView }) {
  const qc = useQueryClient();
  const [newItem, setNewItem] = useState("");
  const notify = useTaskNotice();
  const items = parseChecklist(task.notes);
  const mutate = useMutation({
    mutationFn: (patch: TaskPatch) => api.editTask(task.id, patch),
    onSuccess: ({ task: saved }, vars) => {
      if (vars.add_checklist_items?.length) setNewItem("");
      qc.setQueryData<TaskDetail>(["task", task.id], (detail) => detail && { ...detail, task: saved });
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["task", task.id] });
      qc.invalidateQueries({ queryKey: ["context"] });
    },
    onError: (err: Error) => {
      qc.invalidateQueries({ queryKey: ["task", task.id] });
      qc.invalidateQueries({ queryKey: ["brief"] });
      notify({ color: "red", title: "Not saved", message: err.message }, "Task was not saved.");
    },
  });

  return (
    <Stack gap="xs">
      <SectionHeader
        title="Checklist"
        {...(items.length > 0 ? { count: items.length } : {})}
        {...(items.length > 0 ? { subtitle: `${task.checklist.done} of ${task.checklist.total} done` } : {})}
      />
      {items.length > 0 && (
        <Stack gap={6}>
          {items.map((item) => (
            <Checkbox
              key={`${item.index}-${item.text}`}
              size="sm"
              checked={item.checked}
              disabled={mutate.isPending}
              label={
                <Text size="sm" {...(item.checked ? { td: "line-through", c: "dimmed" } : {})}>
                  {item.text}
                </Text>
              }
              onChange={() =>
                mutate.mutate({
                  revision: task.revision,
                  toggle_checklist_items: [{ item: item.index, checked: !item.checked }],
                })
              }
            />
          ))}
        </Stack>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const val = newItem.trim();
          if (!val || mutate.isPending) return;
          mutate.mutate({ revision: task.revision, add_checklist_items: [val] });
        }}
      >
        <TextInput
          size="xs"
          placeholder="Add checklist item and press Enter..."
          value={newItem}
          onChange={(e) => setNewItem(e.currentTarget.value)}
          leftSection={<IconPlus size={14} stroke={2} />}
        />
      </form>
    </Stack>
  );
}

function TaskEditor({ task, onDone }: { task: TaskView; onDone: () => void }) {
  const qc = useQueryClient();
  const tz =
    qc.getQueryData<{ timezone?: string }>(["brief"])?.timezone ??
    qc.getQueryData<{ timezone?: string }>(["me"])?.timezone;
  const workOnly = useScopeMode() === "work";
  const notify = useTaskNotice();
  const form = useForm<Draft>({ initialValues: draftOf(task, tz) });
  const [conflict, setConflict] = useState<TaskView | null>(null);
  const [base, setBase] = useState(task);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);

  // A new revision from elsewhere resets the form only when the user has no unsaved draft.
  useEffect(() => {
    if (task.revision !== base.revision && !form.isDirty()) {
      form.setValues(draftOf(task, tz));
      form.resetDirty(draftOf(task, tz));
      setBase(task);
    }
  }, [task, base.revision, form, tz]);

  const save = useMutation({
    mutationFn: (revision: number) => {
      const v = form.getValues();
      const orig = draftOf(base, tz);
      const patch: TaskPatch = { revision };
      if (v.title !== orig.title) patch.title = v.title;
      if (v.planned_date !== orig.planned_date) patch.planned_date = v.planned_date;
      if (v.due_date !== orig.due_date) patch.due_date = v.due_date;
      if (v.priority !== orig.priority) patch.priority = v.priority;
      if (!workOnly && v.scope !== orig.scope) patch.scope = v.scope;
      if (v.repeat_rule !== orig.repeat_rule) patch.repeat_rule = v.repeat_rule;
      if (v.notes !== orig.notes) patch.notes = v.notes;
      if (v.project !== orig.project) patch.project = v.project;
      return api.editTask(task.id, patch);
    },
    onSuccess: ({ task: saved }) => {
      qc.setQueryData<TaskDetail>(["task", task.id], (detail) => detail && { ...detail, task: saved });
      notify({ message: `Saved ${saved.id}` }, "Work task saved.");
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["task", task.id] });
      qc.invalidateQueries({ queryKey: ["context"] });
      onDone();
    },
    onError: (err: Error) => {
      if (err instanceof ApiError && err.status === 409 && err.body.task) {
        const latest = err.body.task as TaskView;
        if (workOnly && (!isWorkTask(latest) || latest.id !== task.id)) {
          // The normal conflict view shows the latest title. If the task has
          // moved out of work, close the editor rather than offering overwrite.
          qc.setQueryData<TaskDetail>(["task", task.id], (detail) => detail && { ...detail, task: latest });
          qc.invalidateQueries({ queryKey: ["tasks"] });
          qc.invalidateQueries({ queryKey: ["brief"] });
          return;
        }
        setConflict(latest);
        return;
      }
      notify({ color: "red", title: "Not saved", message: err.message }, "Task was not saved.");
    },
  });

  return (
    <>
      <div className="wb-task-drawer-body">
        <Title order={2} className="wb-drawer-title" mb="md" tabIndex={-1} ref={heading}>
          Edit task
        </Title>
        <form
          id="task-edit-form"
          onSubmit={form.onSubmit(() => {
            if (!save.isPending) save.mutate(base.revision);
          })}
        >
          <Stack gap="sm">
            {conflict && (
              <Alert color="yellow" title="This task changed elsewhere">
                <Text size="sm">
                  Latest: <b>{conflict.title}</b>
                  {conflict.planned_date ? ` · planned ${day(conflict.planned_date, tz)}` : ""}
                  {conflict.due_date ? ` · due ${day(conflict.due_date, tz)}` : ""} · {conflict.status}
                </Text>
                <Group mt="xs" gap="xs">
                  <Button size="xs" onClick={() => save.mutate(conflict.revision)}>
                    Save my draft over it
                  </Button>
                  <Button
                    size="xs"
                    variant="default"
                    onClick={() => {
                      const latest = draftOf(conflict, tz);
                      setBase(conflict);
                      form.setValues(latest);
                      form.resetDirty(latest);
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
              <Select
                label="Repeat"
                clearable
                placeholder="Does not repeat"
                value={form.values.repeat_rule || null}
                onChange={(v) => form.setFieldValue("repeat_rule", (v as RepeatRule) ?? "")}
                data={REPEAT_RULES.map((r) => ({ value: r, label: REPEAT_LABEL[r] ?? r }))}
              />
            </SimpleGrid>
            <SimpleGrid className="wb-drawer-fields" cols={2} spacing="sm">
              {!workOnly && (
                <Stack gap={4}>
                  <Text size="sm" fw={500}>
                    Scope
                  </Text>
                  <SegmentedControl
                    size="xs"
                    value={form.values.scope}
                    onChange={(v) => form.setFieldValue("scope", v as TaskScope)}
                    data={[
                      { value: "work", label: "Work" },
                      { value: "personal", label: "Personal" },
                    ]}
                  />
                </Stack>
              )}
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
  const workOnly = useScopeMode() === "work";
  const qc = useQueryClient();
  const tz =
    qc.getQueryData<{ timezone?: string }>(["brief"])?.timezone ??
    qc.getQueryData<{ timezone?: string }>(["me"])?.timezone;
  const { status } = useTaskActions();
  const closed = task.status === "completed" || task.status === "cancelled";
  const fields = [
    { label: "Planned for", value: task.planned_date ? day(task.planned_date, tz) : "Unscheduled" },
    { label: "Deadline", value: task.due_date ? day(task.due_date, tz) : "None set" },
    { label: "Priority", value: PRIORITY_META[task.priority]?.label ?? "Auto" },
    { label: "Project", value: task.project || "General" },
    ...(task.scope === "personal" ? [{ label: "Scope", value: "Personal" }] : []),
    ...(task.repeat_rule ? [{ label: "Repeat", value: REPEAT_LABEL[task.repeat_rule] ?? task.repeat_rule }] : []),
  ];
  const plainNotes = task.notes
    .split(/\r?\n/)
    .filter((l) => !/^\s*[-*]\s+\[[ xX]\]\s+/.test(l))
    .join("\n")
    .trim();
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
          <TaskChecklist task={task} />
          {plainNotes && (
            <Stack gap={6}>
              <SectionHeader title="Notes" />
              <Text size="sm" className="wb-drawer-notes">
                {plainNotes}
              </Text>
            </Stack>
          )}

          {!workOnly && d.evidence.length > 0 && (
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
                        {[e.who, when(e.when, tz)].filter(Boolean).join(" · ")}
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

          {!workOnly && d.history.length > 0 && (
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
                      {when(h.at, tz)}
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
            Created {when(d.task.created_at, tz)}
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
  const workOnly = useScopeMode() === "work";
  const detail = useQuery({ queryKey: ["task", id], queryFn: () => api.task(id) });
  // Titles, metadata and controls all depend on a positively work-scoped
  // current record; a URL id (or a matching cached list row) is not evidence.
  const d = !workOnly || (detail.data?.task.id === id && isWorkTask(detail.data.task)) ? detail.data : undefined;
  const hidden = workOnly && !!detail.data && !d;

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
      <Text fw={600}>Task details</Text>
      {(!workOnly || d) && (
        <Text size="xs" c="dimmed" className="wb-mono">
          {id}
        </Text>
      )}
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
      {hidden && <Text size="sm">Only work tasks can be opened in work-only mode.</Text>}
      {detail.isPending && <Loader size="sm" role="status" aria-label="Loading task details" />}
      {detail.error && (
        <Alert color="red" title="Task unavailable">
          {workOnly ? "Could not load this work task." : detail.error.message}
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
        aria-label={workOnly && !d ? "Task details" : `Task details ${id}`}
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
