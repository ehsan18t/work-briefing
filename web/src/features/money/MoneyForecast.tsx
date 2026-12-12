import { Badge, Divider, Group, Paper, SimpleGrid, Stack, Text, Title } from "@mantine/core";
import { fmtMoney, maskMoneyText } from "../../components/money/MoneyModals";
import { LoadError } from "../../design-system/composites/layout/LoadError";
import { useMoneyForecast } from "./hooks/useMoneyForecast";
import type { MoneyView } from "./types/money";

export function MoneyForecast({ data, hidden }: MoneyView) {
  const cur = data.currency;
  const forecast = useMoneyForecast();
  return (
    <>
      {forecast.error && (
        <div className="tw:mt-4">
          <LoadError
            title="Could not load forecast"
            message={maskMoneyText(forecast.error.message, cur, hidden)}
            onRetry={() => forecast.refetch()}
          />
        </div>
      )}
      {forecast.data && forecast.data.forecast.length > 0 && (
        <Paper withBorder p="md" radius="md" mt="md">
          <Title order={4} mb="sm">
            3-month cashflow forecast
          </Title>
          <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="md">
            {forecast.data.forecast.map((f) => (
              <Paper key={f.month} withBorder p="sm" radius="sm">
                <Group justify="space-between" mb={4}>
                  <Text fw={600}>{f.month}</Text>
                  {f.ringfenced_income_minor > 0 && (
                    <Badge size="xs" color="success" variant="light">
                      Early salary in
                    </Badge>
                  )}
                </Group>
                <Stack gap={2}>
                  <Group justify="space-between">
                    <Text size="xs" c="dimmed">
                      Expected income
                    </Text>
                    <Text size="xs" c="success">
                      {fmtMoney(f.expected_income_minor, cur, hidden)}
                    </Text>
                  </Group>
                  <Group justify="space-between">
                    <Text size="xs" c="dimmed">
                      Bills ({f.bill_items.length})
                    </Text>
                    <Text size="xs">−{fmtMoney(f.bills_minor, cur, hidden)}</Text>
                  </Group>
                  <Group justify="space-between">
                    <Text size="xs" c="dimmed">
                      Planned ({f.planned_items.length})
                    </Text>
                    <Text size="xs">−{fmtMoney(f.planned_minor, cur, hidden)}</Text>
                  </Group>
                  <Group justify="space-between">
                    <Text size="xs" c="dimmed">
                      Savings target
                    </Text>
                    <Text size="xs">−{fmtMoney(f.savings_target_minor, cur, hidden)}</Text>
                  </Group>
                  <Divider my={4} />
                  <Group justify="space-between">
                    <Text size="xs" fw={600}>
                      Projected free
                    </Text>
                    <Text size="xs" fw={700} c={f.projected_free_minor < 0 ? "danger" : "success"}>
                      {fmtMoney(f.projected_free_minor, cur, hidden)}
                    </Text>
                  </Group>
                </Stack>
              </Paper>
            ))}
          </SimpleGrid>
        </Paper>
      )}
    </>
  );
}
