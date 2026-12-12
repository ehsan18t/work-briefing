import { Button, Group, Stack, Text } from "@mantine/core";
import { fmtMoney } from "../../components/money/MoneyModals";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { useForgive } from "./hooks/useForgive";
import type { SettlementProps } from "./types/money";

export function ForgiveDialog(props: SettlementProps) {
  const { data: d, item, hidden } = props;
  const cur = d.currency;

  const { forgiveIouMut, close } = useForgive(props);
  return (
    <ResponsiveDialog
      opened
      onClose={close}
      closeButtonProps={{ disabled: forgiveIouMut.isPending }}
      title="Forgive remaining IOU?"
      size="sm"
    >
      <Stack gap="sm">
        <Text size="sm">
          Forgive <strong>{fmtMoney(item.remaining_minor, cur, hidden)}</strong> with <strong>{item.person}</strong>?
          This closes the IOU without changing cash balances and cannot be undone.
        </Text>
        <Group justify="flex-end">
          <Button variant="default" disabled={forgiveIouMut.isPending} onClick={close}>
            Cancel
          </Button>
          <Button color="danger" onClick={() => forgiveIouMut.mutate()} loading={forgiveIouMut.isPending}>
            Confirm forgive
          </Button>
        </Group>
      </Stack>
    </ResponsiveDialog>
  );
}
