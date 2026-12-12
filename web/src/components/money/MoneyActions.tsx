import { Button, Group } from "@mantine/core";
import type { MoneyActionsProps } from "./types/MoneyForms";

export function MoneyActions({ onClose, submit, pending, disabled, cancelLabel = "Cancel", label }: MoneyActionsProps) {
  return (
    <Group justify="flex-end" gap="xs">
      <Button variant="default" disabled={pending} onClick={onClose}>
        {cancelLabel}
      </Button>
      <Button onClick={submit} loading={pending} disabled={disabled}>
        {label}
      </Button>
    </Group>
  );
}
