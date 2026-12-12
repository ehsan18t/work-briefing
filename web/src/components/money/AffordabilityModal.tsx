import { Alert, Badge, Button, NumberInput, Stack, Text, TextInput } from "@mantine/core";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { fmtMoney, maskMoneyText } from "./formatMoney";
import { useAffordability } from "./hooks/useAffordability";
import type { AffordabilityModalProps } from "./types/MoneyForms";

export function AffordabilityModal(props: AffordabilityModalProps) {
  const { opened, onClose, currency, hidden, month } = props;
  const { amount, setAmount, changeTitle, result, pending, verdictColor, submit, title } = useAffordability(props);
  return (
    <ResponsiveDialog opened={opened} onClose={onClose} title={`Can I afford this? (${month})`} size="md">
      <Stack gap="sm">
        <FieldGroup>
          <NumberInput
            label={`Amount (${currency})`}
            placeholder="e.g. 6500"
            min={1}
            value={amount}
            onChange={setAmount}
          />
          <TextInput label="Item (optional)" placeholder="e.g. Headphones" value={title} onChange={changeTitle} />
        </FieldGroup>
        <Button onClick={submit} loading={pending} disabled={!(Number(amount) > 0)}>
          Check impact
        </Button>
        {result && (
          <Alert color={verdictColor} title={<Badge color={verdictColor}>{result.verdict.replace("_", " ")}</Badge>}>
            <Stack gap={6}>
              <Text size="sm">{maskMoneyText(result.summary, currency, hidden)}</Text>
              <Text size="xs" c="dimmed">
                Safe to spend: {fmtMoney(result.safe_before_minor, currency, hidden)} -&gt;{" "}
                {fmtMoney(result.safe_after_minor, currency, hidden)} · Daily allowance:{" "}
                {fmtMoney(result.daily_allowance_before_minor, currency, hidden)} -&gt;{" "}
                {fmtMoney(result.daily_allowance_after_minor, currency, hidden)}
              </Text>
              {result.tradeoffs.map((t) => (
                <Text key={t} size="xs">
                  • {maskMoneyText(t, currency, hidden)}
                </Text>
              ))}
            </Stack>
          </Alert>
        )}
      </Stack>
    </ResponsiveDialog>
  );
}
