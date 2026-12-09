import { ActionIcon, Anchor, Badge, Checkbox, Group, Menu, Paper, Stack, Text, Tooltip } from "@mantine/core";
import { DatePicker } from "@mantine/dates";
import { notifications } from "@mantine/notifications";
import {
  IconCalendarEvent,
  IconCheck,
  IconClock,
  IconDots,
  IconExternalLink,
  IconFlag,
  IconFlagFilled,
  IconFolder,
  IconUser,
} from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import dayjs from "dayjs";
import { useState } from "react";
import { PRIORITY_LEVELS, type Priority, type TaskPatch, type TaskView } from "../../../shared/types";
import { ApiError, api } from "../api";
import { day, ORIGIN_LABEL, PRIORITY_META } from "../format";

const KIND: Record<string, string> = { review: "Review", rsvp: "RSVP", qa: "QA", reply: "Reply" };

/** Edits and status changes, with conflicts shown instead of silently lost. */
export function useTaskActions() {
  const qc = useQueryClient();
  const done = () => {
    qc.invalidateQueries({ queryKey: ["brief"] });
    qc.invalidateQueries({ queryKey: ["tasks"] });
    qc.invalidateQueries({ queryKey: ["task"] });
  };
  const onError = (err: Error) => {
    const conflict = err instanceof ApiError && err.status === 409;
    notifications.show({
      color: conflict ? "yellow" : "red",
      title: conflict ? "Changed elsewhere" : "Not saved",
      message: conflict ? "This task changed since you loaded it. The latest values are shown now." : err.message,
    });
    done();
  };
  const status = useMutation({
    mutationFn: (v: { task: TaskView; action: "complete" | "drop" | "reopen" }) =>
      api.setStatus(v.task.id, v.action, v.task.revision),
    onSuccess: (_d, v) =>
      notifications.show({
        message: `${v.task.id} ${v.action === "complete" ? "done" : v.action === "drop" ? "dropped" : "reopened"}`,
      }),
    onError,
    onSettled: done,
  });
  const edit = useMutation({
    mutationFn: (v: { id: string; patch: TaskPatch }) => api.editTask(v.id, v.patch),
    onError,
    onSettled: done,
  });
  return { status, edit };
}

function nextWeekday(targetDay: number): string {
  const today = dayjs();
  let diff = targetDay - today.day();
  if (diff <= 0) diff += 7;
  return today.add(diff, "day").format("YYYY-MM-DD");
}

function rowAccent(task: TaskView, closed: boolean): "urgent" | "high" | "followup" | undefined {
  if (closed) return undefined;
  if (task.priority === "urgent" || task.overdue) return "urgent";
  if (task.kind === "review" && task.re_review) return "followup";
  if (task.priority === "high") return "high";
  return undefined;
}

export function TaskRow({
  task,
  showReason = true,
  showProject = true,
}: {
  task: TaskView;
  showReason?: boolean;
  showProject?: boolean;
}) {
  const { status, edit } = useTaskActions();
  const navigate = useNavigate();
  const [planOpen, setPlanOpen] = useState(false);
  const closed = task.status === "completed" || task.status === "cancelled";
  const plan = (value: string | null) => {
    setPlanOpen(false);
    edit.mutate({ id: task.id, patch: { revision: task.revision, planned_date: value } });
  };
  const setPriority = (value: Priority) => {
    edit.mutate({ id: task.id, patch: { revision: task.revision, priority: value } });
  };
  const priMeta = task.priority ? PRIORITY_META[task.priority] : null;
  const originTag = !task.source_id ? ORIGIN_LABEL[task.origin] : "";
  const accent = rowAccent(task, closed);

  const openDetails = () =>
    navigate({
      to: ".",
      search: (prev) => ({ ...prev, id: task.id }),
      resetScroll: false,
    });

  return (
    <Paper
      px="sm"
      py={10}
      pl={accent ? 14 : "sm"}
      radius="md"
      className="wb-row"
      data-closed={closed ? "true" : undefined}
    >
      {accent && <span className="wb-row-accent" data-accent={accent} aria-hidden="true" />}
      <Group wrap="nowrap" align="flex-start" gap="sm">
        <Checkbox
          mt={2}
          aria-label={`Mark ${task.id} done`}
          checked={closed}
          disabled={status.isPending}
          onChange={() => status.mutate({ task, action: closed ? "reopen" : "complete" })}
        />
        <Stack gap={5} style={{ flex: 1, minWidth: 0 }}>
          <Group gap={6} wrap="wrap" align="center">
            <Anchor
              component="button"
              className="wb-row-title"
              td={closed ? "line-through" : undefined}
              onClick={openDetails}
            >
              {task.title}
            </Anchor>
            {task.kind === "review" && task.re_review && (
              <Badge size="xs" color="teal" variant="light">
                Follow-up
              </Badge>
            )}
            {priMeta && task.priority !== "medium" && (
              <Badge
                size="xs"
                color={priMeta.color}
                variant={task.priority === "urgent" ? "filled" : "light"}
                title={task.source_priority ? `App priority (Jira: ${task.source_priority})` : "App priority"}
              >
                {priMeta.label}
              </Badge>
            )}
            {!priMeta && task.source_priority === "Highest" && (
              <Badge size="xs" color="red" variant="light">
                Jira Highest
              </Badge>
            )}
            {task.flags.map((f) => (
              <Badge key={f} size="xs" color="orange" variant="light">
                {f}
              </Badge>
            ))}
          </Group>

          <Group gap={8} wrap="wrap" align="center">
            {showProject && task.project && task.project !== "General" && (
              <Badge
                size="xs"
                variant="default"
                color="gray"
                leftSection={<IconFolder size={10} stroke={2} />}
                styles={{ root: { fontWeight: 500 } }}
              >
                {task.project}
              </Badge>
            )}
            {originTag && (
              <Badge size="xs" variant="light" color="brand">
                {originTag}
              </Badge>
            )}
            {KIND[task.kind] && !(task.kind === "review" && task.re_review) && (
              <Badge size="xs" variant="light" color="gray">
                {KIND[task.kind]}
              </Badge>
            )}
            {showReason && task.reason && (
              <Text size="xs" fw={task.overdue ? 600 : 400} c={task.overdue ? "red" : "dimmed"}>
                {task.reason}
              </Text>
            )}
            {task.due_date && (
              <Group gap={3} wrap="nowrap">
                <IconClock size={12} stroke={1.8} style={{ color: "var(--wb-text-subtle)" }} />
                <Text size="xs" c={task.overdue ? "red" : "dimmed"} className="wb-tabular">
                  Due {day(task.due_date)}
                </Text>
              </Group>
            )}
            {task.planned_date && (
              <Group gap={3} wrap="nowrap">
                <IconCalendarEvent size={12} stroke={1.8} style={{ color: "var(--mantine-color-brand-5)" }} />
                <Text size="xs" c="brand" fw={500} className="wb-tabular">
                  {day(task.planned_date)}
                </Text>
              </Group>
            )}
            {task.requester && (
              <Group gap={3} wrap="nowrap">
                <IconUser size={12} stroke={1.8} style={{ color: "var(--wb-text-subtle)" }} />
                <Text size="xs" c="dimmed">
                  {task.requester}
                </Text>
              </Group>
            )}
            <Text size="xs" c="dimmed" className="wb-mono" style={{ opacity: 0.7 }}>
              {task.id}
            </Text>
          </Group>
        </Stack>

        <Group gap={2} wrap="nowrap" className="wb-row-actions">
          {!closed && (
            <Menu position="bottom-end" withinPortal>
              <Menu.Target>
                <Tooltip label={priMeta ? `Priority: ${priMeta.label}` : "Set priority"}>
                  <ActionIcon
                    size="sm"
                    variant="subtle"
                    color={priMeta ? priMeta.color : "gray"}
                    aria-label="Set priority"
                  >
                    {priMeta ? <IconFlagFilled size={15} /> : <IconFlag size={15} stroke={1.8} />}
                  </ActionIcon>
                </Tooltip>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Label>Priority (this app)</Menu.Label>
                {PRIORITY_LEVELS.map((lvl) => {
                  const meta = PRIORITY_META[lvl];
                  const active = task.priority === lvl;
                  return (
                    <Menu.Item
                      key={lvl}
                      leftSection={<IconFlagFilled size={13} />}
                      rightSection={active ? <IconCheck size={14} /> : undefined}
                      {...(meta?.color ? { color: meta.color } : {})}
                      {...(active ? { fw: 600 } : {})}
                      onClick={() => setPriority(lvl)}
                    >
                      {meta?.label ?? lvl}
                    </Menu.Item>
                  );
                })}
                {task.priority && (
                  <>
                    <Menu.Divider />
                    <Menu.Item onClick={() => setPriority("")}>Reset to Auto</Menu.Item>
                  </>
                )}
              </Menu.Dropdown>
            </Menu>
          )}
          {task.link && (
            <Tooltip label="Open source">
              <ActionIcon
                size="sm"
                variant="subtle"
                color="gray"
                component="a"
                href={task.link}
                target="_blank"
                rel="noreferrer"
                aria-label="Open source"
              >
                <IconExternalLink size={16} stroke={1.8} />
              </ActionIcon>
            </Tooltip>
          )}
          {!closed && (
            <Menu opened={planOpen} onChange={setPlanOpen} position="bottom-end" withinPortal>
              <Menu.Target>
                <Tooltip label="Schedule or defer">
                  <ActionIcon
                    size="sm"
                    variant="subtle"
                    color={task.planned_date ? "brand" : "gray"}
                    aria-label="Plan a day"
                  >
                    <IconCalendarEvent size={16} stroke={1.8} />
                  </ActionIcon>
                </Tooltip>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Label>Schedule for</Menu.Label>
                <Menu.Item onClick={() => plan(dayjs().format("YYYY-MM-DD"))}>Today</Menu.Item>
                <Menu.Item onClick={() => plan(dayjs().add(1, "day").format("YYYY-MM-DD"))}>Tomorrow</Menu.Item>
                <Menu.Item onClick={() => plan(nextWeekday(5))}>Friday</Menu.Item>
                <Menu.Item onClick={() => plan(nextWeekday(1))}>Next Monday</Menu.Item>
                {task.planned_date && (
                  <Menu.Item color="red" onClick={() => plan(null)}>
                    Clear plan
                  </Menu.Item>
                )}
                <Menu.Divider />
                <DatePicker size="xs" value={task.planned_date} onChange={(v) => v && plan(v)} />
              </Menu.Dropdown>
            </Menu>
          )}
          <Menu position="bottom-end" withinPortal>
            <Menu.Target>
              <ActionIcon size="sm" variant="subtle" color="gray" aria-label="More">
                <IconDots size={16} stroke={1.8} />
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item onClick={openDetails}>Open details</Menu.Item>
              {closed ? (
                <Menu.Item onClick={() => status.mutate({ task, action: "reopen" })}>Reopen</Menu.Item>
              ) : (
                <>
                  <Menu.Item onClick={() => status.mutate({ task, action: "complete" })}>Complete</Menu.Item>
                  <Menu.Item color="red" onClick={() => status.mutate({ task, action: "drop" })}>
                    Drop
                  </Menu.Item>
                </>
              )}
            </Menu.Dropdown>
          </Menu>
        </Group>
      </Group>
    </Paper>
  );
}
