import { Alert, Checkbox, SegmentedControl, Select, Stack, TextInput } from "@mantine/core";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { useRecordIou } from "./hooks/useRecordIou";
import { MoneyActions } from "./MoneyActions";
import type { RecordIouModalProps } from "./types/MoneyForms";

export function RecordIouModal(props: RecordIouModalProps) {
  const { opened, currency } = props;
  const { form, canSubmit, invalidAmount, isPreexisting, uncertain, accOptions, pending, locked, close, submit } =
    useRecordIou(props);
  return (
    <ResponsiveDialog
      opened={opened}
      onClose={close}
      closeButtonProps={{ disabled: pending }}
      title="Record lending / borrowing"
      size="md"
    >
      <Stack gap="sm">
        {uncertain && (
          <Alert color="warning">
            This IOU may already be recorded. Retry here with the same details, or close and check the People ledger
            before recording another.
          </Alert>
        )}
        <SegmentedControl
          fullWidth
          {...form.getInputProps("direction")}
          disabled={locked}
          data={[
            { value: "owed_to_me", label: "I lent" },
            { value: "i_owe", label: "I borrowed" },
          ]}
        />
        <FieldGroup>
          <TextInput
            label="Person"
            placeholder="e.g. Rafi"
            {...form.getInputProps("person")}
            disabled={locked}
            required
          />
          <TextInput
            label={`Amount (${currency})`}
            inputMode="decimal"
            {...form.getInputProps("amount")}
            error={invalidAmount ? "Enter at least 0.01 with up to two decimal places." : null}
            disabled={locked}
            required
          />
        </FieldGroup>
        <Checkbox
          label="Already existed before today (Day-1 balance — don't change current cash)"
          {...form.getInputProps("isPreexisting", { type: "checkbox" })}
          disabled={locked}
        />
        {!isPreexisting && (
          <Select
            label="Account (optional — leave blank for Unassigned)"
            clearable
            data={accOptions}
            {...form.getInputProps("account")}
            disabled={locked}
          />
        )}
        <TextInput
          label="Expected payback date (optional)"
          type="date"
          {...form.getInputProps("dueDate")}
          disabled={locked}
        />
        <TextInput label="Note (optional)" {...form.getInputProps("note")} disabled={locked} />
        <MoneyActions
          onClose={close}
          submit={submit}
          pending={pending}
          disabled={!canSubmit}
          cancelLabel={uncertain ? "Close and check ledger" : "Cancel"}
          label={uncertain ? "Retry recording" : "Record IOU"}
        />
      </Stack>
    </ResponsiveDialog>
  );
}
