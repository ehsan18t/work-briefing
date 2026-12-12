import { ActionIcon, Badge, Group, Menu, Paper, Stack, Text, Tooltip } from "@mantine/core";
import { IconBell, IconClock, IconRepeat, IconTrash } from "@tabler/icons-react";
import { CompletionCheckbox } from "../../design-system/primitives/CompletionCheckbox";
import { REPEAT_LABEL } from "../../format";
import { useReminderActions } from "./hooks/useReminderActions";
import { formatReminderAt } from "./reminderTime";
import type { ReminderRowProps } from "./types/Personal";

export function ReminderRow({ reminder, timezone }: ReminderRowProps) {
  const { complete, snooze, remove, pending } = useReminderActions(reminder.id);
  return (
    <Paper px="sm" py={10} radius="md" withBorder className="tw:bg-surface tw:border-rule tw:wrap-anywhere">
      <Group justify="space-between" wrap="nowrap" gap="sm">
        <Group wrap="nowrap" gap="sm" className="tw:flex-1 tw:min-w-0">
          <CompletionCheckbox
            aria-label={`Complete ${reminder.title}`}
            checked={false}
            disabled={pending}
            onChange={complete}
          />
          <Stack gap={2} className="tw:min-w-0">
            <Group gap={6} wrap="wrap">
              <Text size="sm" fw={500}>
                {reminder.title}
              </Text>
              {reminder.sent_at && (
                <Badge size="xs" variant="light" color="warning">
                  Sent
                </Badge>
              )}
              {reminder.repeat_rule && (
                <Badge size="xs" variant="light" color="neutral" leftSection={<IconRepeat size={10} />}>
                  {REPEAT_LABEL[reminder.repeat_rule] ?? reminder.repeat_rule}
                </Badge>
              )}
            </Group>
            <Group gap={6} wrap="wrap">
              <IconBell size={12} className="tw:text-muted" aria-hidden />
              <Text size="xs" c="dimmed" className="tw:tabular-nums">
                {formatReminderAt(reminder.remind_at, timezone)}
                {reminder.notes ? ` · ${reminder.notes}` : ""} · {reminder.id}
              </Text>
            </Group>
          </Stack>
        </Group>
        <Group gap={2} wrap="nowrap">
          <Menu position="bottom-end" withinPortal>
            <Menu.Target>
              <Tooltip label="Snooze">
                <ActionIcon disabled={pending} variant="subtle" color="neutral" aria-label="Snooze reminder">
                  <IconClock size={15} stroke={1.8} />
                </ActionIcon>
              </Tooltip>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Label>Snooze for</Menu.Label>
              <Menu.Item onClick={snooze(15)}>15 minutes</Menu.Item>
              <Menu.Item onClick={snooze(60)}>1 hour</Menu.Item>
              <Menu.Item onClick={snooze(180)}>3 hours</Menu.Item>
            </Menu.Dropdown>
          </Menu>
          <Tooltip label="Delete">
            <ActionIcon
              disabled={pending}
              variant="subtle"
              color="danger"
              aria-label="Delete reminder"
              onClick={remove}
            >
              <IconTrash size={15} stroke={1.8} />
            </ActionIcon>
          </Tooltip>
        </Group>
      </Group>
    </Paper>
  );
}
