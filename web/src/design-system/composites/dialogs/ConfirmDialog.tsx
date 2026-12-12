import { Button, Group, Stack } from "@mantine/core";
import { ResponsiveDialog } from "./ResponsiveDialog";
import type { ConfirmDialogProps } from "./types/Dialog";

export function ConfirmDialog({ opened, onClose, title, children, onConfirm, confirmLabel }: ConfirmDialogProps) {
  return (
    <ResponsiveDialog opened={opened} onClose={onClose} title={title}>
      <Stack>
        <div>{children}</div>
        <Group justify="flex-end">
          <Button type="button" variant="default" data-autofocus onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" color="red" onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </Group>
      </Stack>
    </ResponsiveDialog>
  );
}
