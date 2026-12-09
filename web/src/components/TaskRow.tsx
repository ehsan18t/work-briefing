import { ActionIcon, Anchor, Badge, Checkbox, Group, Menu, Paper, Stack, Text, Tooltip } from "@mantine/core";
import { DatePicker } from "@mantine/dates";
import { notifications } from "@mantine/notifications";
import { IconCalendarEvent, IconDots, IconExternalLink } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import dayjs from "dayjs";
import { useState } from "react";
import type { TaskPatch, TaskView } from "../../../shared/types";
import { ApiError, api } from "../api";
import { day } from "../format";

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

export function TaskRow({ task, showReason = true }: { task: TaskView; showReason?: boolean }) {
  const { status, edit } = useTaskActions();
  const navigate = useNavigate();
  const [planOpen, setPlanOpen] = useState(false);
  const closed = task.status === "completed" || task.status === "cancelled";
  const plan = (value: string | null) => {
    setPlanOpen(false);
    edit.mutate({ id: task.id, patch: { revision: task.revision, planned_date: value } });
  };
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
            {KIND[task.kind] && (
              <Badge size="xs" variant="light">
                {KIND[task.kind]}
              </Badge>
            )}
            {task.priority === "Highest" && (
              <Badge size="xs" color="red">
                Highest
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
                <Tooltip label="Plan a day">
                  <ActionIcon variant="subtle" aria-label="Plan a day">
                    <IconCalendarEvent size={18} />
                  </ActionIcon>
                </Tooltip>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Item onClick={() => plan(dayjs().format("YYYY-MM-DD"))}>Today</Menu.Item>
                <Menu.Item onClick={() => plan(dayjs().add(1, "day").format("YYYY-MM-DD"))}>Tomorrow</Menu.Item>
                <Menu.Item
                  onClick={() =>
                    plan(
                      dayjs().day(5).isBefore(dayjs(), "day")
                        ? dayjs().add(1, "week").day(5).format("YYYY-MM-DD")
                        : dayjs().day(5).format("YYYY-MM-DD"),
                    )
                  }
                >
                  Friday
                </Menu.Item>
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
