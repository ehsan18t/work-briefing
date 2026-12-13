import { NumberInput, SegmentedControl, Select, Stack, Switch, TextInput } from "@mantine/core";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { SearchSelect } from "../../design-system/primitives/SearchSelect";
import { useSaveBill } from "./hooks/useSaveBill";
import { MoneyActions } from "./MoneyActions";
import type { SaveBillModalProps } from "./types/MoneyForms";

export function SaveBillModal(props: SaveBillModalProps) {
  const { opened, onClose, currency } = props;
  const { form, amount, amountKind, accOptions, cardOptions, catOptions, sameAccount, pending, submit, name } =
    useSaveBill(props);
  return (
    <ResponsiveDialog opened={opened} onClose={onClose} title="Add recurring bill" size="md">
      <Stack gap="sm">
        <TextInput
          label="Bill name"
          placeholder="e.g. Rent, Internet, DESCO, Family Support"
          {...form.getInputProps("name")}
          required
        />
        <FieldGroup>
          <SegmentedControl
            {...form.getInputProps("amountKind")}
            data={[
              { value: "fixed", label: "Fixed" },
              { value: "variable", label: "Variable" },
            ]}
          />
          <NumberInput label={`Expected (${currency})`} min={0} {...form.getInputProps("amount")} />
        </FieldGroup>
        <FieldGroup>
          <SearchSelect label="Category" data={catOptions} {...form.getInputProps("category")} />
          <Select label="Cycle" data={["weekly", "monthly", "quarterly", "yearly"]} {...form.getInputProps("cycle")} />
        </FieldGroup>
        <FieldGroup>
          <NumberInput
            label="Hard deadline day (1–31)"
            description="Late fee / problem starts after this"
            min={1}
            max={31}
            allowDecimal={false}
            {...form.getInputProps("dueDay")}
          />
          <NumberInput
            label="Soft deadline day (optional)"
            description="Early warning & notification day"
            placeholder="e.g. 5"
            min={1}
            max={31}
            allowDecimal={false}
            {...form.getInputProps("softDueDay")}
          />
        </FieldGroup>
        <FieldGroup>
          <Select
            label="Default pay from"
            clearable
            data={accOptions}
            {...form.getInputProps("account")}
            error={sameAccount && "The destination card cannot pay itself. Choose another account or clear this field."}
          />
          <Select label="Status" data={["active", "trial", "paused"]} {...form.getInputProps("status")} />
        </FieldGroup>
        {cardOptions.length > 0 && (
          <Select
            label="Credit card bill? Pay to card (books as Transfer)"
            clearable
            data={cardOptions}
            {...form.getInputProps("payToCard")}
          />
        )}
        <Switch label="Auto-pay enabled" {...form.getInputProps("autoPay", { type: "checkbox" })} />
        <MoneyActions
          onClose={onClose}
          submit={submit}
          pending={pending}
          disabled={sameAccount || !name.trim() || (amountKind === "fixed" && !(Number(amount) > 0))}
          label="Save bill"
        />
      </Stack>
    </ResponsiveDialog>
  );
}
