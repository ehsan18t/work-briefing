import { Badge, Button, Group, NumberInput, Paper, Stack, Text, Title } from "@mantine/core";
import { fmtMoney } from "../../components/money/MoneyModals";
import { categoryOptions } from "../../components/money/moneyOptions";
import { SearchSelect } from "../../design-system/primitives/SearchSelect";
import { useBudget } from "./hooks/useBudget";
import styles from "./Money.module.css";
import type { MoneyView } from "./types/money";

export function CategoryBudgets({ data: d, hidden }: MoneyView) {
  const cur = d.currency;
  const expenseCatNames = categoryOptions(d.categories);
  const { budgetCat, setBudgetCat, budgetLimit, setBudgetLimit, setBudgetMut } = useBudget({ data: d, hidden });
  return (
    <Paper withBorder p="md" radius="md" className="tw:@container">
      <Title order={4} mb="sm">
        Monthly category budgets
      </Title>
      <div className={styles.budgetFields}>
        <SearchSelect label="Category" data={expenseCatNames} value={budgetCat} onChange={setBudgetCat} />
        <NumberInput
          label={`Limit (${cur})`}
          placeholder="0 removes"
          min={0}
          allowNegative={false}
          value={budgetLimit}
          onChange={setBudgetLimit}
        />
        <Button
          className="tw:col-span-full"
          onClick={() => setBudgetMut.mutate()}
          loading={setBudgetMut.isPending}
          disabled={budgetLimit === "" || !Number.isFinite(Number(budgetLimit)) || Number(budgetLimit) < 0}
        >
          Set budget
        </Button>
      </div>
      <Stack gap={6}>
        {d.budgets.map((b) => (
          <Group key={b.category} justify="space-between">
            <Group gap={6}>
              <Text size="xs">{b.category}</Text>
              {b.month !== "*" && (
                <Badge size="xs" variant="outline">
                  {b.month}
                </Badge>
              )}
            </Group>
            <Text size="xs" fw={600}>
              {fmtMoney(b.limit_minor, cur, hidden)}/mo
            </Text>
          </Group>
        ))}
      </Stack>
    </Paper>
  );
}
