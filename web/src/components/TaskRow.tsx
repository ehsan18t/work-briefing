import { ActionIcon, Tooltip, UnstyledButton } from "@mantine/core";
import { IconExternalLink, IconSun } from "@tabler/icons-react";
import { CompletionCheckbox } from "../design-system/primitives/CompletionCheckbox";
import { useTaskRow } from "../features/task-row/hooks/useTaskRow";
import { TaskMenu } from "../features/task-row/TaskMenu";
import styles from "../features/task-row/TaskRow.module.css";
import { taskSummary } from "../features/task-row/taskSummary";
import type { TaskRowProps } from "../features/task-row/types/taskRow";

export function TaskRow(props: TaskRowProps) {
  const { task } = props;
  const row = useTaskRow(task);
  const { cue, context, details, overdue } = taskSummary(props, row.today, row.timezone);

  return (
    <li ref={row.element} className={styles.row} data-task-id={task.id} data-selected={row.selected || undefined}>
      <CompletionCheckbox
        aria-label={row.closed ? `Reopen ${task.id}` : `Mark ${task.id} done`}
        checked={row.closed}
        disabled={row.pending}
        onChange={row.toggle}
      />
      <UnstyledButton
        className="tw:min-w-0 tw:flex-1 tw:min-h-target tw:text-left tw:rounded-control"
        data-task-title
        aria-expanded={row.selected}
        onClick={row.openDetails}
      >
        <span className={styles.title} data-closed={row.closed || undefined}>
          {task.title}
        </span>
        <span className="tw:block tw:mt-0.5 tw:text-caption tw:leading-snug tw:tabular-nums tw:text-muted">
          {cue && (
            <span className={overdue || /^urgent/i.test(cue) ? "tw:text-danger tw:font-medium" : undefined}>{cue}</span>
          )}
          {cue && context && " · "}
          {context}
        </span>
      </UnstyledButton>
      <div className="tw:flex tw:items-center">
        {!row.closed && task.planned_date !== row.today && (
          <Tooltip label="Plan for today">
            <ActionIcon
              className={styles.action}
              variant="subtle"
              aria-label="Plan for today"
              onClick={row.planToday}
              disabled={row.pending}
            >
              <IconSun size={17} stroke={1.75} />
            </ActionIcon>
          </Tooltip>
        )}
        {task.link && (
          <Tooltip label="Open source">
            <ActionIcon
              className={styles.action}
              data-source
              variant="subtle"
              component="a"
              href={task.link}
              target="_blank"
              rel="noreferrer"
              aria-label="Open source"
            >
              <IconExternalLink size={16} stroke={1.75} />
            </ActionIcon>
          </Tooltip>
        )}
        <TaskMenu task={task} row={row} details={details} />
      </div>
    </li>
  );
}
