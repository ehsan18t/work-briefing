import { Alert, NumberInput, Stack, Text } from "@mantine/core";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { fmtMoney } from "./formatMoney";
import { useReconcileAccount } from "./hooks/useReconcileAccount";
import { MoneyActions } from "./MoneyActions";
import type { ReconcileAccountModalProps } from "./types/MoneyForms";

export function ReconcileAccountModal(props: ReconcileAccountModalProps) {
  const { account, currency, hidden } = props;
  const { actual, setActual, posting, submit } = useReconcileAccount(props);
  return (
    <ResponsiveDialog
      opened
      onClose={posting.close}
      closeButtonProps={{ disabled: posting.pending }}
      title={`Reconcile ${account.name}`}
      size="sm"
    >
      <Stack gap="sm">
        {posting.uncertain && (
          <Alert color="warning">
            This reconciliation may already be recorded. Retry it here with the same balance, or close and check the
            ledger.
          </Alert>
        )}
        <Text size="xs" c="dimmed">
          Tracked balance when opened: {fmtMoney(account.balance_minor, currency, hidden)}
        </Text>
        <NumberInput
          label={`Actual balance right now (${currency})`}
          placeholder="Enter actual balance"
          value={actual}
          onChange={setActual}
          disabled={posting.locked}
        />
        <MoneyActions
          onClose={posting.close}
          submit={submit}
          pending={posting.pending}
          disabled={actual === "" || !Number.isFinite(Number(actual))}
          cancelLabel={posting.uncertain ? "Close and check ledger" : "Cancel"}
          label={posting.uncertain ? "Retry reconciliation" : "Snap balance"}
        />
      </Stack>
    </ResponsiveDialog>
  );
}
