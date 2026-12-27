import { Badge, Group, Paper, Stack, Text } from "@mantine/core";
import { day, PRIORITY_META } from "../../format";
import type { MeetingCommitmentRowProps } from "./types/context";

export function MeetingCommitmentRow({ task, timezone, reason, onOpen }: MeetingCommitmentRowProps) {
  const metaReason =
    task.reason && reason?.reason && task.reason.trim().toLowerCase() === reason.reason.trim().toLowerCase()
      ? ""
      : task.reason;
  const meta = [
    task.id,
    task.requester ? `for ${task.requester}` : "",
    task.due_date ? `due ${day(task.due_date, timezone)}` : "",
    metaReason,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Paper
      component="button"
      type="button"
      p="xs"
      radius="md"
      className="wb-row"
      style={{ cursor: "pointer", width: "100%", textAlign: "left" }}
      onClick={onOpen}
    >
      <Stack gap={3}>
        <Group gap={6} wrap="wrap">
          <Text size="sm" fw={500} className="tw:wrap-anywhere">
            {task.title}
          </Text>
          {task.priority && (
            <Badge size="xs" variant="light" color={PRIORITY_META[task.priority]?.color ?? "neutral"}>
              {task.priority}
            </Badge>
          )}
        </Group>
        {meta && (
          <Text size="xs" c="dimmed" className="wb-tabular tw:wrap-anywhere">
            {meta}
          </Text>
        )}
        {reason?.reason && (
          <Text size="xs" className="tw:text-ink tw:wrap-anywhere">
            {reason.reason}
          </Text>
        )}
        {reason?.quote && (
          <blockquote className="tw:m-0 tw:border-l-2 tw:border-accent tw:pl-2 tw:text-caption tw:leading-snug tw:text-muted tw:line-clamp-2 tw:wrap-anywhere">
            {reason.quote}
          </blockquote>
        )}
      </Stack>
    </Paper>
  );
}
