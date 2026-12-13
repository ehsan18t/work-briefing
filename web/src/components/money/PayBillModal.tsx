import { Alert, NumberInput, Select, Stack, Text } from "@mantine/core";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { usePayBill } from "./hooks/usePayBill";
import { MoneyActions } from "./MoneyActions";
import type { PayBillModalProps } from "./types/MoneyForms";

export function PayBillModal(props: PayBillModalProps) {
  const { bill, currency } = props;
  const {
    amount,
    setAmount,
    setAccount,
    posting,
    canSubmit,
    invalidAmount,
    sourceRequired,
    sourceOptions,
    invalidAccount,
    submit,
    account,
  } = usePayBill(props);
  const emptySource = sourceRequired ? "Choose an account" : "Unassigned";
  const sourceError = sourceRequired
    ? "Choose an active account other than the destination."
    : "Account unavailable. Clear the selection or choose another account.";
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
          label={sourceRequired ? "Pay from account" : "Pay from account (optional)"}
          required={sourceRequired}
          aria-required={sourceRequired}
          placeholder={invalidAccount && account ? "Unavailable account" : emptySource}
          clearable
          clearButtonProps={{ "aria-label": "Clear account", "aria-hidden": false, tabIndex: 0 }}
          error={!posting.locked && invalidAccount ? sourceError : null}
          nothingFoundMessage={sourceRequired ? "No other active accounts" : "No active accounts"}
          data={sourceOptions}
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
