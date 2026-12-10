import { ActionIcon, Anchor, Badge, Checkbox, Group, Menu, Stack, Text, Tooltip } from "@mantine/core";
import { DatePicker } from "@mantine/dates";
import { notifications } from "@mantine/notifications";
import {
  IconArrowLeft,
  IconCalendarEvent,
  IconCheck,
  IconChevronRight,
  IconClock,
  IconDots,
  IconExternalLink,
  IconFlag,
  IconFlagFilled,
  IconFolder,
  IconLayoutSidebarRight,
  IconRotateClockwise,
  IconTrash,
  IconUser,
} from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import dayjs from "dayjs";
import { useEffect, useRef, useState } from "react";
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
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuView, setMenuView] = useState<"actions" | "priority" | "schedule">("actions");
  const firstItem = useRef<HTMLButtonElement>(null);
  const backItem = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (menuOpen) (menuView === "actions" ? firstItem : backItem).current?.focus({ preventScroll: true });
  }, [menuOpen, menuView]);
  const closed = task.status === "completed" || task.status === "cancelled";
  const plan = (value: string | null) => {
    setMenuOpen(false);
    edit.mutate({ id: task.id, patch: { revision: task.revision, planned_date: value } });
  };
  const setPriority = (value: Priority) => {
    edit.mutate({ id: task.id, patch: { revision: task.revision, priority: value } });
  };
  const priMeta = task.priority ? PRIORITY_META[task.priority] : null;
  const originTag = task.source_id?.startsWith("jira:")
    ? "Jira"
    : task.source_id?.startsWith("github:") || task.source_id?.startsWith("review:")
      ? "GitHub"
      : ORIGIN_LABEL[task.origin] || (task.created_by === "website" ? "Manual" : "");
  const accent = rowAccent(task, closed);
  const showRequester =
    task.requester && !(showReason && task.reason?.toLowerCase().includes(task.requester.toLowerCase()));

  const openDetails = () =>
    navigate({
      to: ".",
      search: (prev) => ({ ...prev, id: task.id }),
      resetScroll: false,
    });

  return (
    <div className="wb-row" data-closed={closed || undefined} data-accent={accent}>
      <div className="wb-row-layout">
        <Checkbox
          className="wb-row-check"
          label={<span aria-hidden="true" />}
          aria-label={closed ? `Reopen ${task.id}` : `Mark ${task.id} done`}
          checked={closed}
          disabled={status.isPending}
          onChange={() => status.mutate({ task, action: closed ? "reopen" : "complete" })}
        />
        <Stack gap={6} className="wb-row-content">
          <Anchor
            component="button"
            className="wb-row-title"
            td={closed ? "line-through" : undefined}
            onClick={openDetails}
          >
            {task.title}
          </Anchor>
          <Group gap={7} wrap="wrap" align="center" className="wb-row-meta">
            {task.kind === "review" && task.re_review && (
              <Badge size="xs" color="brand" variant="light">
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
              <Badge size="xs" variant="light" color="brand" className="wb-source-tag">
                {originTag}
              </Badge>
            )}
            {KIND[task.kind] && !(task.kind === "review" && task.re_review) && (
              <Badge size="xs" variant="light" color="gray">
                {KIND[task.kind]}
              </Badge>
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
            {showReason && task.reason && (
              <Text size="xs" fw={task.overdue ? 600 : 400} c={task.overdue ? "red" : "dimmed"}>
                {task.reason}
              </Text>
            )}
            {showRequester && (
              <Group gap={3} wrap="nowrap">
                <IconUser size={12} stroke={1.8} style={{ color: "var(--wb-text-subtle)" }} />
                <Text size="xs" c="dimmed">
                  {task.requester}
                </Text>
              </Group>
            )}
            <Text size="xs" c="dimmed" className="wb-mono">
              {task.id}
            </Text>
          </Group>
        </Stack>

        <Group gap={2} wrap="nowrap" className="wb-row-actions">
          {task.link && (
            <Tooltip label="Open source">
              <ActionIcon
                size={36}
                variant="subtle"
                color="gray"
                className="wb-row-source"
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
          <Menu
            position="bottom-end"
            width={menuView === "schedule" ? 266 : 208}
            opened={menuOpen}
            onChange={(opened) => {
              if (opened) setMenuView("actions");
              setMenuOpen(opened);
            }}
            withinPortal
            withInitialFocusPlaceholder={false}
          >
            <Menu.Target>
              <ActionIcon
                size={36}
                variant="subtle"
                color="gray"
                className="wb-row-more"
                aria-label={`Actions for ${task.id}`}
              >
                <IconDots size={20} stroke={1.8} />
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown>
              {menuView === "actions" ? (
                <>
                  <Menu.Item
                    ref={firstItem}
                    leftSection={<IconLayoutSidebarRight size={16} stroke={1.8} />}
                    onClick={openDetails}
                  >
                    Open details
                  </Menu.Item>
                  {task.link && (
                    <Menu.Item
                      component="a"
                      href={task.link}
                      target="_blank"
                      rel="noreferrer"
                      leftSection={<IconExternalLink size={16} stroke={1.8} />}
                    >
                      Open source
                    </Menu.Item>
                  )}
                  {!closed && (
                    <>
                      <Menu.Item
                        leftSection={<IconFlag size={16} stroke={1.8} />}
                        rightSection={<IconChevronRight size={14} stroke={1.8} />}
                        closeMenuOnClick={false}
                        onClick={() => setMenuView("priority")}
                      >
                        Set priority
                      </Menu.Item>
                      <Menu.Item
                        leftSection={<IconCalendarEvent size={16} stroke={1.8} />}
                        rightSection={<IconChevronRight size={14} stroke={1.8} />}
                        closeMenuOnClick={false}
                        onClick={() => setMenuView("schedule")}
                      >
                        Schedule
                      </Menu.Item>
                    </>
                  )}
                  <Menu.Divider />
                  {closed ? (
                    <Menu.Item
                      leftSection={<IconRotateClockwise size={16} stroke={1.8} />}
                      onClick={() => status.mutate({ task, action: "reopen" })}
                    >
                      Reopen
                    </Menu.Item>
                  ) : (
                    <>
                      <Menu.Item
                        leftSection={<IconCheck size={16} stroke={1.8} />}
                        onClick={() => status.mutate({ task, action: "complete" })}
                      >
                        Complete
                      </Menu.Item>
                      <Menu.Item
                        color="red"
                        leftSection={<IconTrash size={16} stroke={1.8} />}
                        onClick={() => status.mutate({ task, action: "drop" })}
                      >
                        Drop
                      </Menu.Item>
                    </>
                  )}
                </>
              ) : (
                <>
                  <Menu.Item
                    ref={backItem}
                    leftSection={<IconArrowLeft size={16} stroke={1.8} />}
                    closeMenuOnClick={false}
                    onClick={() => setMenuView("actions")}
                  >
                    Back to actions
                  </Menu.Item>
                  <Menu.Divider />
                  {menuView === "priority" ? (
                    <>
                      <Menu.Label>Task priority</Menu.Label>
                      {PRIORITY_LEVELS.map((value) => {
                        const meta = PRIORITY_META[value];
                        return (
                          <Menu.Item
                            key={value}
                            leftSection={<IconFlagFilled size={14} />}
                            rightSection={task.priority === value ? <IconCheck size={15} /> : undefined}
                            {...(meta?.color ? { color: meta.color } : {})}
                            onClick={() => setPriority(value)}
                          >
                            {meta?.label ?? value}
                          </Menu.Item>
                        );
                      })}
                      {task.priority && <Menu.Item onClick={() => setPriority("")}>Reset to Auto</Menu.Item>}
                    </>
                  ) : (
                    <>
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
                      <DatePicker
                        className="wb-row-calendar"
                        size="xs"
                        value={task.planned_date}
                        onChange={(v) => v && plan(v)}
                      />
                    </>
                  )}
                </>
              )}
            </Menu.Dropdown>
          </Menu>
        </Group>
      </div>
    </div>
  );
}
