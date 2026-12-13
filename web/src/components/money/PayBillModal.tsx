import { Alert, NumberInput, Select, Stack, Text } from "@mantine/core";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { usePayBill } from "./hooks/usePayBill";
import { MoneyActions } from "./MoneyActions";
import type { PayBillModalProps } from "./types/MoneyForms";

export function PayBillModal(props: PayBillModalProps) {
  const { bill, accountOptions, currency } = props;
  const { amount, setAmount, setAccount, posting, canSubmit, invalidAmount, staleAccount, submit, account } =
    usePayBill(props);
  return (
    <ResponsiveDialog
      opened
      onClose={posting.close}
      closeButtonProps={{ disabled: posting.pending }}
      title={`Pay ${bill.name}`}
      size="sm"
    >
      <Stack gap="sm">
        <Text size="sm">Due {bill.next_due_date}</Text>
        {posting.uncertain && (
          <Alert color="warning">
            This payment may already be recorded. Retry the same payment here, or close and check the bill before paying
            again.
          </Alert>
        )}
        <NumberInput
          label={`Amount paid (${currency})`}
          placeholder="Enter amount"
          required
          clampBehavior="none"
          error={invalidAmount ? "Enter a valid payment of at least 0.01." : null}
          min={0.01}
          decimalScale={2}
          value={amount}
          disabled={posting.locked}
          onChange={setAmount}
        />
        <Select
          label="Pay from account (optional)"
          placeholder={staleAccount ? "Unavailable account" : "Unassigned"}
          clearable
          clearButtonProps={{ "aria-label": "Clear account", "aria-hidden": false, tabIndex: 0 }}
          error={
            !posting.locked && staleAccount
              ? "Account unavailable. Clear the selection or choose another account."
              : null
          }
          nothingFoundMessage="No active accounts"
          data={accountOptions}
          value={account}
          disabled={posting.locked}
          onChange={setAccount}
        />
        <MoneyActions
          onClose={posting.close}
          submit={submit}
          pending={posting.pending}
          disabled={!canSubmit}
          cancelLabel={posting.uncertain ? "Close and check bill" : "Cancel"}
          label={posting.uncertain ? "Retry payment" : "Confirm paid"}
        />
      </Stack>
    </ResponsiveDialog>
  );
}
