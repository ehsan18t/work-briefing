import { Alert, SegmentedControl, Select, Stack, TextInput } from "@mantine/core";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { goalLabel } from "./formatMoney";
import { useContributeGoal } from "./hooks/useContributeGoal";
import { MoneyActions } from "./MoneyActions";
import type { ContributeGoalModalProps } from "./types/MoneyForms";

export function ContributeGoalModal(props: ContributeGoalModalProps) {
  const { goal, currency } = props;
  const {
    form,
    kind,
    canSubmit,
    invalidAmount,
    staleSource,
    staleDestination,
    uncertain,
    liquidOptions,
    savingsOptions,
    pending,
    locked,
    close,
    submit,
  } = useContributeGoal(props);
  return (
    <ResponsiveDialog
      opened={Boolean(goal)}
      onClose={close}
      closeButtonProps={{ disabled: pending }}
      title={`Contribute to ${goalLabel(goal, props.hidden)}`}
      size="md"
    >
      <Stack gap="sm">
        {uncertain && (
          <Alert color="warning">
            This contribution may already be recorded. Retry here with the same details, or close and check the goal
            before contributing again.
          </Alert>
        )}
        <SegmentedControl
          fullWidth
          {...form.getInputProps("kind")}
          disabled={locked}
          data={[
            { value: "earmark", label: "Earmark" },
            { value: "transfer", label: "Transfer to savings" },
          ]}
        />
        <TextInput
          label={`Amount (${currency})`}
          inputMode="decimal"
          {...form.getInputProps("amount")}
          error={invalidAmount ? "Enter at least 0.01 with up to two decimal places." : null}
          disabled={locked}
          required
        />
        <Select
          label={kind === "transfer" ? "From liquid account" : "Held in account (optional)"}
          required={kind === "transfer"}
          clearable
          clearButtonProps={{ "aria-label": "Clear account", "aria-hidden": false, tabIndex: 0 }}
          data={liquidOptions}
          {...form.getInputProps("account")}
          error={!locked && staleSource ? "Account unavailable. Clear the selection or choose another account." : null}
          nothingFoundMessage="No active bank, mobile money or cash accounts"
          disabled={locked}
        />
        {kind === "transfer" && (
          <Select
            label="Destination savings/DPS account"
            required
            placeholder="Choose a savings or DPS account"
            data={savingsOptions}
            {...form.getInputProps("toAccount")}
            error={!locked && staleDestination ? "Destination unavailable. Choose another account." : null}
            nothingFoundMessage="No active savings or DPS accounts"
            disabled={locked}
          />
        )}
        <TextInput label="Note (optional)" {...form.getInputProps("note")} disabled={locked} />
        <MoneyActions
          onClose={close}
          submit={submit}
          pending={pending}
          disabled={!canSubmit}
          cancelLabel={uncertain ? "Close and check goal" : "Cancel"}
          label={uncertain ? "Retry contribution" : "Save contribution"}
        />
      </Stack>
    </ResponsiveDialog>
  );
}
