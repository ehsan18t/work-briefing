import { ActionIcon, Anchor, Badge, Checkbox, Group, Menu, Paper, Stack, Text, Tooltip } from "@mantine/core";
import { DatePicker } from "@mantine/dates";
import { notifications } from "@mantine/notifications";
import { IconCalendarEvent, IconDots, IconExternalLink, IconFlag, IconFlagFilled } from "@tabler/icons-react";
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

  return (
    <Paper withBorder p="sm" radius="md">
      <Group wrap="nowrap" align="flex-start" gap="sm">
        <Checkbox
          mt={2}
          aria-label={`Mark ${task.id} done`}
          checked={closed}
          disabled={status.isPending}
          onChange={() => status.mutate({ task, action: closed ? "reopen" : "complete" })}
        />
        <Stack gap={4} style={{ flex: 1, minWidth: 0 }}>
          <Group gap={6} wrap="wrap">
            <Anchor
              component="button"
              fw={600}
              c="var(--mantine-color-text)"
              td={closed ? "line-through" : undefined}
              onClick={() => navigate({ to: "/tasks", search: { id: task.id } })}
              style={{ textAlign: "left" }}
            >
              {task.title}
            </Anchor>
            {task.kind === "review" && task.re_review && (
              <Badge size="xs" color="teal" variant="filled">
                Follow-up
              </Badge>
            )}
            {priMeta && (
              <Badge
                size="xs"
                color={priMeta.color}
                variant={task.priority === "urgent" ? "filled" : "light"}
                title={task.source_priority ? `App priority (Jira: ${task.source_priority})` : "App priority"}
              >
                {priMeta.label}
              </Badge>
            )}
            {showProject && task.project && task.project !== "General" && (
              <Badge size="xs" variant="outline" color="gray">
                {task.project}
              </Badge>
            )}
            {originTag && (
              <Badge size="xs" variant="dot" color="indigo">
                {originTag}
              </Badge>
            )}
            {KIND[task.kind] && !(task.kind === "review" && task.re_review) && (
              <Badge size="xs" variant="light">
                {KIND[task.kind]}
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
          <Group gap="xs" wrap="wrap">
            {showReason && task.reason && (
              <Text size="sm" c={task.overdue ? "red" : "dimmed"}>
                {task.reason}
              </Text>
            )}
            {task.due_date && (
              <Text size="sm" c="dimmed">
                · due {day(task.due_date)}
              </Text>
            )}
            {task.planned_date && (
              <Text size="sm" c="indigo">
                · planned {day(task.planned_date)}
              </Text>
            )}
            {task.requester && (
              <Text size="sm" c="dimmed">
                · {task.requester}
              </Text>
            )}
            <Text size="xs" c="dimmed">
              {task.id}
            </Text>
          </Group>
        </Stack>
        <Group gap={2} wrap="nowrap">
          {!closed && (
            <Menu position="bottom-end" withinPortal>
              <Menu.Target>
                <Tooltip label={priMeta ? `Priority: ${priMeta.label}` : "Set priority"}>
                  <ActionIcon variant="subtle" color={priMeta ? priMeta.color : "gray"} aria-label="Set priority">
                    {priMeta ? <IconFlagFilled size={17} /> : <IconFlag size={17} />}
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
                      {...(meta?.color ? { color: meta.color } : {})}
                      {...(active ? { fw: 700 } : {})}
                      onClick={() => setPriority(lvl)}
                    >
                      {meta?.label ?? lvl}
                      {active ? " ✓" : ""}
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
                variant="subtle"
                component="a"
                href={task.link}
                target="_blank"
                rel="noreferrer"
                aria-label="Open source"
              >
                <IconExternalLink size={18} />
              </ActionIcon>
            </Tooltip>
          )}
          {!closed && (
            <Menu opened={planOpen} onChange={setPlanOpen} position="bottom-end" withinPortal>
              <Menu.Target>
                <Tooltip label="Schedule / defer">
                  <ActionIcon variant="subtle" aria-label="Plan a day">
                    <IconCalendarEvent size={18} />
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
              <ActionIcon variant="subtle" aria-label="More">
                <IconDots size={18} />
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item onClick={() => navigate({ to: "/tasks", search: { id: task.id } })}>Open details</Menu.Item>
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
