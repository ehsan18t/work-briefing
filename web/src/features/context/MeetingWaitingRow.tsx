import { Paper, Stack, Text } from "@mantine/core";
import { day } from "../../format";
import type { MeetingWaitingRowProps } from "./types/context";

export function MeetingWaitingRow({ item, timezone, reason }: MeetingWaitingRowProps) {
  const meta = [item.who, item.due ? `promised ${day(item.due, timezone)}` : "", item.id].filter(Boolean).join(" · ");

  return (
    <Paper p="xs" radius="md" className="wb-surface-subtle">
      <Stack gap={2}>
        <Text size="sm" fw={500} className="tw:wrap-anywhere">
          {item.title}
        </Text>
        {meta && (
          <Text size="xs" c="dimmed" className="wb-tabular tw:wrap-anywhere">
            {meta}
          </Text>
        )}
        {reason && (
          <Text size="xs" className="tw:text-ink tw:wrap-anywhere">
            {reason}
          </Text>
        )}
      </Stack>
    </Paper>
  );
}
