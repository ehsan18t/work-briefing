import { Checkbox, NumberInput, Stack, TextInput } from "@mantine/core";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { SearchSelect } from "../../design-system/primitives/SearchSelect";
import { useSavePlanned } from "./hooks/useSavePlanned";
import { MoneyActions } from "./MoneyActions";
import type { SavePlannedModalProps } from "./types/MoneyForms";

export function SavePlannedModal(props: SavePlannedModalProps) {
  const { opened, onClose, currency } = props;
  const { form, canSubmit, invalidAmount, catOptions, monthValue, pending, submit } = useSavePlanned(props);
  return (
    <ResponsiveDialog opened={opened} onClose={onClose} title="Plan a future expense" size="md">
      <Stack gap="sm">
        <TextInput
          label="What are you planning to spend on?"
          placeholder="e.g. Car servicing, Mom's gift, Dentist"
          {...form.getInputProps("title")}
          required
        />
        <FieldGroup>
          <TextInput
            label={`Estimated amount (${currency})`}
            inputMode="decimal"
            {...form.getInputProps("amount")}
            error={invalidAmount ? "Enter at least 0.01 with up to two decimal places." : null}
            required
          />
          <SearchSelect label="Category" data={catOptions} {...form.getInputProps("category")} />
        </FieldGroup>
        <FieldGroup>
          <TextInput
            label="Target month (YYYY-MM)"
            placeholder={form.values.dueDate.slice(0, 7) || "Leave blank for undated"}
            {...form.getInputProps("targetMonth")}
            value={monthValue}
          />
          <TextInput label="Exact date (optional)" type="date" {...form.getInputProps("dueDate")} />
        </FieldGroup>
        <NumberInput
          label="Split as EMI across months (1 = single spend)"
          min={1}
          max={60}
          allowDecimal={false}
          {...form.getInputProps("emiMonths")}
        />
        <Checkbox
          label="Also create a linked Personal task (auto-closes when marked paid)"
          {...form.getInputProps("createTask", { type: "checkbox" })}
        />
        <TextInput label="Notes (optional)" {...form.getInputProps("notes")} />
        <MoneyActions onClose={onClose} submit={submit} pending={pending} disabled={!canSubmit} label="Save plan" />
      </Stack>
    </ResponsiveDialog>
  );
}
