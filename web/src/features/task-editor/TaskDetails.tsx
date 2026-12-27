import { ActionIcon, Anchor, Button, Group, Text, TextInput, Title } from "@mantine/core";
import {
  IconCalendarDue,
  IconCalendarEvent,
  IconCheck,
  IconEdit,
  IconExternalLink,
  IconFlag,
  IconFolder,
  IconPlus,
  IconRepeat,
} from "@tabler/icons-react";
import type { Ref } from "react";
import type { TaskDetail } from "../../../../shared/types";
import { useScopeMode } from "../../app/hooks/presentation";
import { CompletionCheckbox } from "../../design-system/primitives/CompletionCheckbox";
import { day, PRIORITY_META, REPEAT_LABEL, when } from "../../format";
import { useTaskDetails } from "./hooks/useTaskDetails";
import { TaskActivity } from "./TaskActivity";
import styles from "./TaskEditor.module.css";
import { TaskSourceCard } from "./TaskSourceCard";

export function TaskDetails({
  detail,
  timezone,
  editButton,
  onEdit,
  onClose,
}: {
  detail: TaskDetail;
  timezone: string | undefined;
  editButton: Ref<HTMLButtonElement>;
  onEdit: () => void;
  onClose: () => void;
}) {
  const { task } = detail;
  const workOnly = useScopeMode() === "work";
  const { closed, pending, items, notes, item, changeItem, add, toggle, drop, changeStatus, action } = useTaskDetails(
    task,
    onClose,
  );
  const primaryEvidence = detail.evidence[0];
  const showTopLink = Boolean(task.link && task.link !== primaryEvidence?.link);
  const fields = [
    { Icon: IconCalendarEvent, label: "Planned for", value: day(task.planned_date, timezone) || "Unscheduled" },
    { Icon: IconCalendarDue, label: "Deadline", value: day(task.due_date, timezone) || "None set" },
    { Icon: IconFlag, label: "Priority", value: PRIORITY_META[task.priority]?.label ?? "Auto" },
    { Icon: IconFolder, label: "Project", value: task.project || "General" },
    ...(task.repeat_rule
      ? [{ Icon: IconRepeat, label: "Repeat", value: REPEAT_LABEL[task.repeat_rule] ?? task.repeat_rule }]
      : []),
    ...(task.source_priority ? [{ Icon: IconFlag, label: "Jira priority", value: task.source_priority }] : []),
  ];
  return (
    <>
      <div className={styles.body}>
        <div className="tw:grid tw:gap-5 tw:*:min-w-0">
          <div>
            <Text size="xs" fw={600} className="tw:text-accent tw:capitalize">
              {[task.scope, task.status.replaceAll("_", " "), task.tier?.replaceAll("_", " ")]
                .filter(Boolean)
                .join(" · ")}
            </Text>
            <Title order={2} className="tw:mt-2 tw:text-heading tw:font-heading tw:tracking-heading">
              {task.title}
            </Title>
            {task.reason && (
              <Text size="sm" mt="xs" c={task.overdue ? "var(--wb-danger)" : "dimmed"}>
                {task.reason}
              </Text>
            )}
            {showTopLink && (
              <Anchor
                href={task.link}
                target="_blank"
                rel="noreferrer"
                size="sm"
                className="tw:inline-flex tw:min-h-target tw:items-center tw:gap-2"
              >
                Open source <IconExternalLink size={18} aria-hidden="true" />
              </Anchor>
            )}
          </div>
          {primaryEvidence && <TaskSourceCard evidence={primaryEvidence} timezone={timezone} />}
          <dl className="tw:m-0 tw:grid tw:grid-cols-2 tw:gap-4 tw:border-y tw:border-rule tw:py-5 tw:*:min-w-0">
            {fields.map(({ Icon, label, value }) => (
              <div key={label}>
                <dt className="tw:flex tw:items-center tw:gap-2 tw:text-caption tw:text-muted">
                  <Icon size={18} stroke={1.75} aria-hidden="true" />
                  {label}
                </dt>
                <dd className="tw:m-0 tw:mt-1 tw:text-body tw:font-medium tw:tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          <section>
            <Group justify="space-between" mb="xs">
              <Title order={3}>Checklist</Title>
              {items.length > 0 && (
                <Text size="xs" c="dimmed" role="status" className="tw:tabular-nums">
                  {task.checklist.done} of {task.checklist.total} done
                </Text>
              )}
            </Group>
            {items.map((entry) => (
              <CompletionCheckbox
                key={entry.index}
                checked={entry.checked}
                disabled={pending}
                label={
                  <span className={entry.checked ? "tw:text-muted tw:line-through" : undefined}>{entry.text}</span>
                }
                onChange={toggle(entry.index)}
              />
            ))}
            <form onSubmit={add}>
              <TextInput
                aria-label="New checklist item"
                placeholder="Add a checklist item"
                readOnly={pending}
                value={item}
                onChange={changeItem}
                rightSection={
                  <ActionIcon
                    type="submit"
                    aria-label="Add checklist item"
                    variant="subtle"
                    disabled={!item.trim() || pending}
                  >
                    <IconPlus size={20} aria-hidden="true" />
                  </ActionIcon>
                }
              />
            </form>
          </section>
          {notes && (
            <section>
              <Title order={3} mb="xs">
                Notes
              </Title>
              <Text size="sm" className="tw:whitespace-pre-wrap">
                {notes}
              </Text>
            </section>
          )}
          {!workOnly && <TaskActivity detail={detail} timezone={timezone} />}
          <Text size="xs" c="dimmed" className="tw:tabular-nums">
            Created {when(task.created_at, timezone)}
            {task.created_by ? ` on the ${task.created_by === "bot" ? "bot" : "website"}` : ""} · Revision{" "}
            {task.revision}
          </Text>
        </div>
      </div>
      <footer className={styles.actions}>
        {!closed && (
          <Button
            color="danger"
            variant="subtle"
            me="auto"
            onClick={drop}
            loading={action === "drop"}
            disabled={pending}
          >
            Drop
          </Button>
        )}
        <Button
          ref={editButton}
          variant="default"
          aria-label="Edit task"
          leftSection={<IconEdit size={18} aria-hidden="true" />}
          onClick={onEdit}
          disabled={pending}
        >
          Edit
        </Button>
        <Button
          leftSection={closed ? null : <IconCheck size={18} aria-hidden="true" />}
          onClick={changeStatus}
          loading={!!action && action !== "drop"}
          disabled={pending}
        >
          {closed ? "Reopen" : "Complete"}
        </Button>
      </footer>
    </>
  );
}
