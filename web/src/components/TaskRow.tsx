import { ActionIcon, Anchor, Checkbox, Group, Menu, Tooltip } from "@mantine/core";
import { DatePicker } from "@mantine/dates";
import {
  IconArrowLeft,
  IconCalendarEvent,
  IconCheck,
  IconChevronRight,
  IconDots,
  IconExternalLink,
  IconFlag,
  IconFlagFilled,
  IconLayoutSidebarRight,
  IconRotateClockwise,
  IconSun,
  IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import dayjs from "dayjs";
import { useEffect, useRef, useState } from "react";
import { PRIORITY_LEVELS, type Priority, type TaskPatch, type TaskView } from "../../../shared/types";
import { ApiError, api } from "../api";
import { day, localDayKey, ORIGIN_LABEL, PRIORITY_META, REPEAT_LABEL } from "../format";
import { useTaskNotice } from "../presentation";

const KIND: Record<string, string> = { review: "Review", rsvp: "RSVP", qa: "QA", reply: "Reply" };

/** Edits and status changes, with conflicts shown instead of silently lost. */
export function useTaskActions() {
  const notify = useTaskNotice();
  const qc = useQueryClient();
  const done = () => {
    qc.invalidateQueries({ queryKey: ["brief"] });
    qc.invalidateQueries({ queryKey: ["tasks"] });
    qc.invalidateQueries({ queryKey: ["task"] });
    qc.invalidateQueries({ queryKey: ["context"] });
  };
  const onError = (err: Error) => {
    const conflict = err instanceof ApiError && err.status === 409;
    notify(
      {
        color: conflict ? "yellow" : "red",
        title: conflict ? "Changed elsewhere" : "Not saved",
        message: conflict ? "This task changed since you loaded it. The latest values are shown now." : err.message,
      },
      conflict ? "Task changed elsewhere; refreshing." : "Task was not saved.",
    );
    done();
  };
  const status = useMutation({
    mutationFn: (v: { task: TaskView; action: "complete" | "drop" | "reopen" }) =>
      api.setStatus(v.task.id, v.action, v.task.revision),
    onSuccess: (d, v) => {
      const tz =
        qc.getQueryData<{ timezone?: string }>(["brief"])?.timezone ??
        qc.getQueryData<{ timezone?: string }>(["me"])?.timezone;
      notify(
        {
          message:
            v.action === "complete" && v.task.repeat_rule
              ? `${v.task.id} done. Next: ${day(d.task.due_date || d.task.planned_date, tz)}`
              : `${v.task.id} ${v.action === "complete" ? "done" : v.action === "drop" ? "dropped" : "reopened"}`,
        },
        "Task status updated.",
      );
    },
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

function nextWeekday(targetDay: number, fromDayStr: string): string {
  const today = dayjs(fromDayStr);
  let diff = targetDay - today.day();
  if (diff <= 0) diff += 7;
  return today.add(diff, "day").format("YYYY-MM-DD");
}

export function TaskRow({
  task,
  showReason = true,
  showProject = true,
  showScope = true,
}: {
  task: TaskView;
  showReason?: boolean;
  showProject?: boolean;
  showScope?: boolean;
}) {
  const { status, edit } = useTaskActions();
  const navigate = useNavigate();
  const selected = useRouterState({ select: (s) => s.location.search.id === task.id });
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuView, setMenuView] = useState<"actions" | "priority" | "schedule">("actions");
  const firstItem = useRef<HTMLButtonElement>(null);
  const backItem = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (menuOpen) (menuView === "actions" ? firstItem : backItem).current?.focus({ preventScroll: true });
  }, [menuOpen, menuView]);
  const qc = useQueryClient();
  const briefData = qc.getQueryData<{ today?: string; timezone?: string }>(["brief"]);
  const meData = qc.getQueryData<{ timezone?: string }>(["me"]);
  const closed = task.status === "completed" || task.status === "cancelled";
  const tz = briefData?.timezone ?? meData?.timezone;
  const todayStr = briefData?.today ?? (tz ? localDayKey(new Date().toISOString(), tz) : dayjs().format("YYYY-MM-DD"));
  const plannedToday = task.planned_date === todayStr;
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
      : ORIGIN_LABEL[task.origin] || (task.created_by === "web" || task.created_by === "website" ? "Manual" : "");
  const followUp = task.kind === "review" && task.re_review;
  const context = [
    showProject && task.project !== "General" && task.project !== "Personal" ? task.project : "",
    originTag,
    followUp ? "" : KIND[task.kind],
    task.checklist.total > 0 ? `${task.checklist.done}/${task.checklist.total} items` : "",
    task.repeat_rule ? (REPEAT_LABEL[task.repeat_rule] ?? task.repeat_rule) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const showRequester =
    task.requester && !(showReason && task.reason?.toLowerCase().includes(task.requester.toLowerCase()));

  const openDetails = () =>
    navigate({
      to: ".",
      search: (prev) => ({ ...prev, id: task.id }),
      resetScroll: false,
    });

  return (
    <li className="wb-row wb-task-row" data-closed={closed || undefined} data-selected={selected || undefined}>
      <div className="wb-row-layout">
        <Checkbox
          className="wb-row-check"
          label={<span aria-hidden="true" />}
          aria-label={closed ? `Reopen ${task.id}` : `Mark ${task.id} done`}
          checked={closed}
          disabled={status.isPending}
          onChange={() => status.mutate({ task, action: closed ? "reopen" : "complete" })}
        />

        <div className="wb-row-content">
          <Anchor
            component="button"
            aria-expanded={selected}
            className="wb-row-title"
            td={closed ? "line-through" : undefined}
            onClick={openDetails}
          >
            {task.title}
          </Anchor>
          <div className="wb-row-meta">
            {showScope && task.scope === "personal" && (
              <span className="wb-task-signal" data-tone="followup">
                Personal
              </span>
            )}
            {followUp && (
              <span className="wb-task-signal" data-tone="followup">
                Follow-up
              </span>
            )}
            {priMeta && task.priority !== "medium" && (
              <span
                className="wb-task-signal"
                data-tone={task.priority}
                title={task.source_priority ? `App priority (Jira: ${task.source_priority})` : "App priority"}
              >
                {priMeta.label}
              </span>
            )}
            {!priMeta && task.source_priority === "Highest" && (
              <span className="wb-task-signal" data-tone="urgent">
                Jira Highest
              </span>
            )}
            {task.flags.map((flag) => (
              <span className="wb-task-signal" data-tone="flag" key={flag}>
                {flag}
              </span>
            ))}
            {context && <span>{context}</span>}
            {showReason && task.reason && <span data-overdue={Boolean(task.overdue) || undefined}>{task.reason}</span>}
            {showRequester && <span>{task.requester}</span>}
            <span className="wb-row-id wb-tabular">{task.id}</span>
          </div>
        </div>

        <div className="wb-task-dates wb-tabular">
          {task.due_date && (
            <span data-overdue={Boolean(task.overdue) || undefined}>
              Due <time dateTime={localDayKey(task.due_date, tz)}>{day(task.due_date, tz)}</time>
            </span>
          )}
          {task.planned_date && (
            <span className="wb-task-planned">
              Planned <time dateTime={task.planned_date}>{day(task.planned_date, tz)}</time>
            </span>
          )}
        </div>

        <Group gap={2} wrap="nowrap" className="wb-row-actions">
          {!closed && !plannedToday && (
            <Tooltip label="Plan for today">
              <ActionIcon
                size={36}
                variant="subtle"
                color="gray"
                className="wb-row-plan"
                aria-label="Plan for today"
                onClick={() => plan(todayStr)}
              >
                <IconSun size={16} stroke={1.8} />
              </ActionIcon>
            </Tooltip>
          )}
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
                      <Menu.Item onClick={() => plan(todayStr)}>Today</Menu.Item>
                      <Menu.Item onClick={() => plan(dayjs(todayStr).add(1, "day").format("YYYY-MM-DD"))}>
                        Tomorrow
                      </Menu.Item>
                      <Menu.Item onClick={() => plan(nextWeekday(5, todayStr))}>Friday</Menu.Item>
                      <Menu.Item onClick={() => plan(nextWeekday(1, todayStr))}>Next Monday</Menu.Item>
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
    </li>
  );
}
