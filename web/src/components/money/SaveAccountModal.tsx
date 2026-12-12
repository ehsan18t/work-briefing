import { NumberInput, Select, Stack, TagsInput, TextInput } from "@mantine/core";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { useSaveAccount } from "./hooks/useSaveAccount";
import { MoneyActions } from "./MoneyActions";
import type { SaveAccountModalProps } from "./types/MoneyForms";

export function SaveAccountModal(props: SaveAccountModalProps) {
  const { opened, onClose, currency } = props;
  const { form, pending, submit, type, name } = useSaveAccount(props);
  return (
    <ResponsiveDialog opened={opened} onClose={onClose} title="Add money account / location" size="md">
      <Stack gap="sm">
        <TextInput
          label="Account name"
          placeholder="e.g. City Bank, bKash, Cash"
          {...form.getInputProps("name")}
          required
        />
        <Select
          label="Location type"
          data={[
            { value: "bank", label: "Bank" },
            { value: "mfs", label: "Mobile Banking (bKash / Nagad / Rocket)" },
            { value: "cash", label: "Cash" },
            { value: "savings", label: "Savings Account" },
            { value: "dps_fdr", label: "DPS / FDR" },
            { value: "credit_card", label: "Credit Card" },
          ]}
          {...form.getInputProps("type")}
        />
        <NumberInput
          label={`Current / Opening balance (${currency})`}
          description="Day-1 starting balance — does not count as income (use negative for existing credit card debt)"
          {...form.getInputProps("opening")}
        />
        {type === "credit_card" && (
          <FieldGroup>
            <NumberInput label={`Credit limit (${currency})`} min={0} {...form.getInputProps("creditLimit")} />
            <NumberInput
              label="Statement day"
              min={1}
              max={31}
              allowDecimal={false}
              {...form.getInputProps("statementDay")}
            />
            <NumberInput label="Due day" min={1} max={31} allowDecimal={false} {...form.getInputProps("dueDay")} />
          </FieldGroup>
        )}
        <TagsInput
          label="Short aliases for AI/Telegram (optional)"
          placeholder="e.g. city, main bank"
          {...form.getInputProps("aliases")}
        />
        <MoneyActions onClose={onClose} submit={submit} pending={pending} disabled={!name.trim()} label="Add account" />
      </Stack>
    </ResponsiveDialog>
  );
}
