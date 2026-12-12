import { Button, Group, Select, Stack, TextInput } from "@mantine/core";
import { IconRepeat } from "@tabler/icons-react";
import { REPEAT_RULES } from "../../../../shared/types";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { REPEAT_LABEL } from "../../format";
import { useAddReminder } from "./hooks/useAddReminder";
import type { AddReminderProps } from "./types/Personal";

export function AddReminderModal(props: AddReminderProps) {
  const { onClose } = props;
  const { form, submit, pending } = useAddReminder(props);
  return (
    <ResponsiveDialog opened onClose={onClose} title="New timed reminder">
      <form onSubmit={submit}>
        <Stack gap="sm">
          <TextInput
            data-autofocus
            label="What should I remind you about?"
            placeholder="e.g. Buy Napa and Vitamin D"
            {...form.getInputProps("title")}
            required
          />
          <FieldGroup>
            <TextInput label="Date" type="date" {...form.getInputProps("date")} required />
            <TextInput label="Time" type="time" {...form.getInputProps("time")} required />
          </FieldGroup>
          <Select
            label="Repeat"
            clearable
            placeholder="One-time"
            leftSection={<IconRepeat size={15} />}
            {...form.getInputProps("repeat")}
            data={REPEAT_RULES.map((r) => ({ value: r, label: REPEAT_LABEL[r] ?? r }))}
          />
          <TextInput label="Notes (optional)" placeholder="Pharmacy near home" {...form.getInputProps("notes")} />
          <Group justify="flex-end" pt="xs">
            <Button variant="default" type="button" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={pending} disabled={!form.values.title.trim()}>
              Schedule reminder
            </Button>
          </Group>
        </Stack>
      </form>
    </ResponsiveDialog>
  );
}
