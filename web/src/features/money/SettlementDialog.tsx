import { Alert, NumberInput, Select, Stack, Text } from "@mantine/core";
import { MoneyActions } from "../../components/money/MoneyActions";
import { fmtMoney } from "../../components/money/MoneyModals";
import { accountOptions } from "../../components/money/moneyOptions";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { useSettlement } from "./hooks/useSettlement";
import type { SettlementProps } from "./types/money";

export function SettlementDialog(props: SettlementProps) {
  const { item, data: d, hidden } = props;
  const cur = d.currency;
  const accSelectData = accountOptions(d.accounts);
  const { settleIouAmt, setSettleIouAmt, settleIouAcc, setSettleIouAcc, posting, canSubmit, submit } =
    useSettlement(props);
  return (
    <ResponsiveDialog
      opened
      onClose={posting.close}
      closeButtonProps={{ disabled: posting.pending }}
      title={`Settle IOU with ${item.person}`}
      size="sm"
    >
      <Stack gap="sm">
        {posting.uncertain && (
          <Alert color="warning">
            This repayment may already be recorded. Retry here with the same details, or close and check the People
            ledger before making another payment.
          </Alert>
        )}
        <Text size="xs" c="dimmed">
          Remaining: {fmtMoney(item.remaining_minor, cur, hidden)}
        </Text>
        <NumberInput
          label={`Repayment amount (${cur})`}
          placeholder="Enter amount"
          required
          clampBehavior="none"
          error={settleIouAmt !== "" && !canSubmit ? "Enter a valid payment of at least 0.01." : null}
          min={0.01}
          decimalScale={2}
          disabled={posting.locked}
          value={settleIouAmt}
          onChange={setSettleIouAmt}
        />
        <Select
          label="Account (Bank / bKash / Cash)"
          placeholder="Leave empty for Unassigned"
          clearable
          data={accSelectData}
          disabled={posting.locked}
          value={settleIouAcc}
          onChange={setSettleIouAcc}
        />
        <MoneyActions
          onClose={posting.close}
          pending={posting.pending}
          submit={submit}
          disabled={!canSubmit}
          label={posting.uncertain ? "Retry repayment" : "Record repayment"}
          cancelLabel={posting.uncertain ? "Close and check ledger" : "Cancel"}
        />
      </Stack>
    </ResponsiveDialog>
  );
}
