import { Button, Group, Stack } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { ResponsiveDialog } from "./ResponsiveDialog";
import type { ConfirmDialogProps } from "./types/Dialog";

export function ConfirmDialog({ opened, onClose, title, children, onConfirm, confirmLabel }: ConfirmDialogProps) {
  return (
    <ResponsiveDialog opened={opened} onClose={onClose} title={title}>
      <Stack>
        <Group wrap="nowrap" align="flex-start" gap="sm">
          <IconAlertTriangle size={20} className="tw:shrink-0 tw:text-danger" aria-hidden="true" />
          <div>{children}</div>
        </Group>
        <Group justify="flex-end" gap="xs">
          <Button type="button" variant="default" data-autofocus onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" color="danger" onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </Group>
      </Stack>
    </ResponsiveDialog>
  );
}
