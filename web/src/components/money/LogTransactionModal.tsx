import { Alert, NumberInput, SegmentedControl, Stack, TagsInput, TextInput } from "@mantine/core";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { SearchSelect } from "../../design-system/primitives/SearchSelect";
import { useLogTransaction } from "./hooks/useLogTransaction";
import { MoneyActions } from "./MoneyActions";
import type { LogTransactionModalProps } from "./types/MoneyForms";

export function LogTransactionModal(props: LogTransactionModalProps) {
  const { currency } = props;
  const {
    form,
    kind,
    accOptions,
    catOptions,
    posting,
    submit,
    canSubmit,
    changeKind,
    defaultCash,
    validSource,
    validDestination,
  } = useLogTransaction(props);
  return (
    <ResponsiveDialog
      opened
      onClose={posting.close}
      closeButtonProps={{ disabled: posting.pending }}
      title="Log transaction"
      size="md"
    >
      <Stack gap="sm">
        {posting.uncertain && (
          <Alert color="warning">
            This transaction may already be recorded. Retry the same transaction here, or close and check the ledger
            before starting another.
          </Alert>
        )}
        <SegmentedControl
          fullWidth
          disabled={posting.locked}
          value={kind}
          onChange={changeKind}
          data={[
            { value: "expense", label: "Expense" },
            { value: "income", label: "Income" },
            { value: "transfer", label: "Transfer" },
            { value: "refund", label: "Refund" },
          ]}
        />
        <FieldGroup>
          <NumberInput
            disabled={posting.locked}
            label={`Amount (${currency})`}
            placeholder="0"
            min={0.01}
            decimalScale={2}
            {...form.getInputProps("amount")}
            required
          />
          {kind === "transfer" && (
            <NumberInput
              disabled={posting.locked}
              label={`Fee (${currency}, optional)`}
              placeholder="e.g. 92.50"
              min={0}
              decimalScale={2}
              {...form.getInputProps("fee")}
            />
          )}
        </FieldGroup>
        <SearchSelect
          disabled={posting.locked}
          label={kind === "transfer" ? "From account" : "Account (leave empty for Unassigned)"}
          placeholder={kind === "transfer" ? "Pick source account" : "Unassigned — label later"}
          clearable
          data={accOptions}
          {...form.getInputProps("account")}
          required={kind === "transfer"}
          error={
            kind === "transfer" &&
            !posting.locked &&
            form.values.account &&
            !validSource &&
            "Choose an active source account."
          }
        />
        {kind === "transfer" && (
          <SearchSelect
            disabled={posting.locked}
            label="To account"
            required={!defaultCash}
            description={
              !posting.locked &&
              defaultCash &&
              form.values.toAccount === null &&
              `Leave empty to transfer to ${defaultCash.name} (cash).`
            }
            placeholder="Pick destination account"
            clearable
            data={accOptions.map((option) => ({ ...option, disabled: option.value === form.values.account }))}
            {...form.getInputProps("toAccount")}
            error={
              !posting.locked &&
              form.values.toAccount &&
              !validDestination &&
              "Choose a different active destination account."
            }
          />
        )}
        {kind !== "transfer" && (
          <SearchSelect
            disabled={posting.locked}
            label={kind === "income" ? "Income source" : "Category"}
            data={catOptions}
            {...form.getInputProps("category")}
          />
        )}
        <TextInput
          disabled={posting.locked}
          label={kind === "income" ? "Payer / Source name" : "Merchant / Where"}
          placeholder={kind === "income" ? "e.g. Sazim, Client X" : "e.g. Unimart, Uber, ATM"}
          {...form.getInputProps("merchant")}
        />
        <FieldGroup>
          <TextInput
            disabled={posting.locked}
            label="Date (optional)"
            type="date"
            {...form.getInputProps("occurredOn")}
          />
          {kind === "income" && (
            <TextInput
              disabled={posting.locked}
              label="Budget month (optional)"
              placeholder="YYYY-MM (auto next mo for late salary)"
              {...form.getInputProps("budgetMonth")}
            />
          )}
        </FieldGroup>
        {kind === "expense" && (
          <TagsInput
            disabled={posting.locked}
            label="Split equally with people (optional)"
            description="Deducts full bill from your account, counts only your share as spend, and creates IOUs for friends"
            placeholder="Type a name and press Enter"
            {...form.getInputProps("splitPeople")}
          />
        )}
        <TagsInput
          disabled={posting.locked}
          label="Tags (optional)"
          placeholder="e.g. eid, trip, medical"
          {...form.getInputProps("tags")}
        />
        <TextInput disabled={posting.locked} label="Note (optional)" {...form.getInputProps("note")} />
        <MoneyActions
          onClose={posting.close}
          submit={submit}
          pending={posting.pending}
          disabled={!canSubmit}
          cancelLabel={posting.uncertain ? "Close and check ledger" : "Cancel"}
          label={posting.uncertain ? "Retry transaction" : "Save"}
        />
      </Stack>
    </ResponsiveDialog>
  );
}
