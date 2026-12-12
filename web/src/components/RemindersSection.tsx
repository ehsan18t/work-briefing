import { Group, Stack } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import type { ReminderView } from "../../../shared/types";
import { SectionAddButton } from "../design-system/composites/layout/SectionAddButton";
import { AddReminderModal } from "../features/personal/AddReminderModal";
import { ReminderRow } from "../features/personal/ReminderRow";
import { EmptyState } from "./EmptyState";
import { SectionHeader } from "./SectionHeader";

export function RemindersSection({ reminders, timezone }: { reminders: ReminderView[]; timezone: string }) {
  const [adding, { open, close }] = useDisclosure();
  return (
    <Stack gap="xs">
      <Group justify="space-between" align="center" wrap="nowrap" gap="xs">
        <SectionHeader
          title="Timed reminders"
          count={reminders.length}
          subtitle="Sent via Telegram at the exact minute"
        />
        <SectionAddButton label="Add reminder" onClick={open} />
      </Group>

      {reminders.length ? (
        <Stack gap={6}>
          {reminders.map((r) => (
            <ReminderRow key={r.id} reminder={r} timezone={timezone} />
          ))}
        </Stack>
      ) : (
        <EmptyState message="No timed reminders scheduled. Add one here, via MCP, or by messaging your Telegram bot." />
      )}
      {adding && <AddReminderModal timezone={timezone} onClose={close} />}
    </Stack>
  );
}
