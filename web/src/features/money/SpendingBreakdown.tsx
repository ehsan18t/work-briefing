import { Divider, Group, Paper, Progress, Stack, Text, Title } from "@mantine/core";
import { fmtMoney } from "../../components/money/MoneyModals";
import type { MoneyView } from "./types/money";

export function SpendingBreakdown({ data: d, hidden }: MoneyView) {
  const cur = d.currency;
  const maxCatSpend = Math.max(1, ...d.expense_by_category.map((x) => x.amount_minor));
  const maxIncSource = Math.max(1, ...d.income_by_source.map((x) => x.amount_minor));
  return (
    <>
      {/* Expense by Category */}
      <Paper withBorder p="md" radius="md">
        <Title order={4} mb="sm">
          Spending by category ({d.month})
        </Title>
        {d.expense_by_category.length === 0 ? (
          <Text size="sm" c="dimmed">
            No expenses logged for {d.month} yet.
          </Text>
        ) : (
          <Stack gap="xs">
            {d.expense_by_category.slice(0, 8).map((row) => (
              <div key={row.category}>
                <Group justify="space-between" mb={2}>
                  <Text size="sm">{row.category}</Text>
                  <Text size="sm" fw={600}>
                    {fmtMoney(row.amount_minor, cur, hidden)}
                  </Text>
                </Group>
                <Progress
                  value={hidden ? 0 : Math.round((row.amount_minor / maxCatSpend) * 100)}
                  size="sm"
                  color="warning"
                />
              </div>
            ))}
          </Stack>
        )}
      </Paper>

      {/* Income by Source & Category Budgets */}
      <Paper withBorder p="md" radius="md">
        <Title order={4} mb="sm">
          Income by source ({d.month})
        </Title>
        {d.income_by_source.length === 0 ? (
          <Text size="sm" c="dimmed" mb="md">
            No income logged for {d.month}.
          </Text>
        ) : (
          <Stack gap="xs" mb="md">
            {d.income_by_source.map((row) => (
              <div key={row.source}>
                <Group justify="space-between" mb={2}>
                  <Text size="sm">{row.source}</Text>
                  <Text size="sm" fw={600} c="success">
                    +{fmtMoney(row.amount_minor, cur, hidden)}
                  </Text>
                </Group>
                <Progress
                  value={hidden ? 0 : Math.round((row.amount_minor / maxIncSource) * 100)}
                  size="sm"
                  color="success"
                />
              </div>
            ))}
          </Stack>
        )}
        <Divider my="sm" />
        <Title order={5} mb="xs">
          Category budgets
        </Title>
        {d.budgets.length === 0 ? (
          <Text size="xs" c="dimmed">
            Set monthly budgets in Accounts &amp; Goals.
          </Text>
        ) : (
          <Stack gap="xs">
            {d.budgets.map((b) => (
              <div key={b.category}>
                <Group justify="space-between" mb={2}>
                  <Text size="xs" fw={500}>
                    {b.category}
                  </Text>
                  <Text
                    size="xs"
                    c={b.pace_status === "over" ? "danger" : b.pace_status === "watch" ? "warning" : "dimmed"}
                  >
                    {fmtMoney(b.spent_minor, cur, hidden)} / {fmtMoney(b.limit_minor, cur, hidden)} (
                    {hidden ? "••%" : `${b.pct}%`})
                  </Text>
                </Group>
                <Progress
                  value={hidden ? 0 : Math.min(100, b.pct)}
                  size="sm"
                  color={b.pace_status === "over" ? "danger" : b.pace_status === "watch" ? "warning" : "success"}
                />
              </div>
            ))}
          </Stack>
        )}
      </Paper>
    </>
  );
}
