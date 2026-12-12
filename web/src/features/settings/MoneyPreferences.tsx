import { NumberInput, TextInput } from "@mantine/core";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { Section } from "./Section";
import type { FormProps } from "./types/form";

export function MoneyPreferences({
  form,
  changeTarget,
  changeCurrency,
}: FormProps & { changeTarget: (v: number | string) => void; changeCurrency: (value: string) => void }) {
  const v = form.values;
  return (
    <Section
      title="Money preferences"
      description="Base currency, monthly savings target, and early-salary next-month assignment."
    >
      <FieldGroup>
        <TextInput
          label="Base currency (3-letter code)"
          maxLength={3}
          value={v.money?.currency ?? "BDT"}
          onChange={(e) => changeCurrency(e.currentTarget.value)}
        />
        <NumberInput
          label="Default monthly savings target"
          min={0}
          allowNegative={false}
          allowDecimal={false}
          value={v.money?.default_monthly_savings_minor ? Math.round(v.money.default_monthly_savings_minor / 100) : ""}
          placeholder="0"
          onChange={changeTarget}
        />
      </FieldGroup>
      <FieldGroup>
        <NumberInput
          label="Early salary cutoff day"
          description="Salary logged on/after this day auto-assigns to next month"
          min={1}
          max={28}
          {...form.getInputProps("money.early_salary_day")}
        />
        <NumberInput label="Budget cycle start day" min={1} max={28} {...form.getInputProps("money.cycle_start_day")} />
      </FieldGroup>
    </Section>
  );
}
