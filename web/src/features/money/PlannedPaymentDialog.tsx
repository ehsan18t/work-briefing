import { Alert, Checkbox, NumberInput, Select, Stack, Text } from "@mantine/core";
import { planLabel } from "../../components/money/formatMoney";
import { MoneyActions } from "../../components/money/MoneyActions";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { usePlannedPayment } from "./hooks/usePlannedPayment";
import type { PaymentProps } from "./types/money";

export function PlannedPaymentDialog(props: PaymentProps) {
  const { item: payPlannedItem, data: d } = props;
  const cur = d.currency;
  const {
    covered,
    canSubmit,
    invalidAmount,
    staleAccount,
    accSelectData,
    payPlannedAmt,
    setPayPlannedAmt,
    payPlannedAcc,
    setPayPlannedAcc,
    payPlannedPartial,
    setPayPlannedPartial,
    posting,
    submit,
  } = usePlannedPayment(props);
  const locked = posting.locked || covered;
  return (
    <ResponsiveDialog
      opened
      onClose={posting.close}
      closeButtonProps={{ disabled: posting.pending }}
      title={`Mark "${planLabel(payPlannedItem, props.hidden)}" paid`}
      size="sm"
    >
      <Stack gap="sm">
        {posting.uncertain && (
          <Alert color="warning">
            The payment may have been recorded. Retry here with the same details, or check the plan before starting
            another payment.
          </Alert>
        )}
        {covered && <Text size="sm">This plan is already covered. Finalize it without posting another payment.</Text>}
        <NumberInput
          label={`Actual amount paid (${cur})`}
          placeholder="Enter amount"
          required={!covered}
          clampBehavior="none"
          error={invalidAmount ? "Enter a valid payment of at least 0.01." : null}
          min={0.01}
          decimalScale={2}
          disabled={locked}
          value={payPlannedAmt}
          onChange={setPayPlannedAmt}
        />
        <Select
          label="Paid from account (optional)"
          placeholder={staleAccount ? "Unavailable account" : "Unassigned"}
          clearable
          clearButtonProps={{ "aria-label": "Clear account", "aria-hidden": false, tabIndex: 0 }}
          error={!locked && staleAccount ? "Account unavailable. Clear the selection or choose another account." : null}
          nothingFoundMessage="No active accounts"
          data={accSelectData}
          disabled={locked}
          value={payPlannedAcc}
          onChange={setPayPlannedAcc}
        />
        <Checkbox
          label="Partial payment (keep remaining open)"
          disabled={locked}
          checked={payPlannedPartial}
          onChange={(e) => setPayPlannedPartial(e.currentTarget.checked)}
        />
        <MoneyActions
          onClose={posting.close}
          pending={posting.pending}
          submit={submit}
          disabled={!canSubmit}
          label={posting.uncertain ? "Retry payment" : covered ? "Finalize without payment" : "Mark paid"}
          cancelLabel={posting.uncertain ? "Close and check ledger" : "Cancel"}
        />
      </Stack>
    </ResponsiveDialog>
  );
}
