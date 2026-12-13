import { Alert, Badge, Button, Group, Paper, Progress, SimpleGrid, Stack, Text, Title } from "@mantine/core";
import { IconChevronDown, IconChevronUp, IconPlus } from "@tabler/icons-react";
import { fmtMoney, goalLabel, maskMoneyText } from "../../components/money/formatMoney";
import { ContributeButton } from "./ContributeButton";
import type { MoneyView, OpenDialog } from "./types/money";

export function MoneySummaryCards({
  data: d,
  hidden,
  open,
  showUnassigned,
  showBreakdown,
  setShowBreakdown,
}: MoneyView & {
  open: OpenDialog;
  showUnassigned: () => void;
  showBreakdown: boolean;
  setShowBreakdown: (show: boolean) => void;
}) {
  const g = d.guardrails;
  const cur = d.currency;
  const statusColor = g.status === "on_track" ? "success" : g.status === "caution" ? "warning" : "danger";
  const statusLabel = g.status === "on_track" ? "On track" : g.status === "caution" ? "Caution" : "At risk";
  return (
    <>
      <SimpleGrid cols={{ base: 1, sm: 2, lg: 4 }} spacing="md" mb="md">
        {/* 1. Strict Safe to Spend */}
        <Paper withBorder p="md" radius="md">
          <Group justify="space-between" mb={4}>
            <Text size="xs" fw={600} tt="uppercase" c="dimmed">
              Safe to spend
            </Text>
            <Badge size="sm" color={statusColor}>
              {statusLabel}
            </Badge>
          </Group>
          <Title order={2} {...(g.safe_to_spend_minor < 0 ? { c: "danger" } : {})}>
            {fmtMoney(g.safe_to_spend_minor, cur, hidden)}
          </Title>
          <Text size="xs" c="dimmed" mt={4}>
            Current balances, not a forecast. Unpaid bills: through {d.month}, including arrears. Planned spending and
            savings target: {d.month} only.
          </Text>
          {g.days_left > 0 && (
            <Text size="xs" c="dimmed" mt={4}>
              {fmtMoney(g.daily_allowance_minor, cur, hidden)}/day · {g.days_left} {g.days_left === 1 ? "day" : "days"}{" "}
              left in {d.month}
            </Text>
          )}
          <Button
            variant="subtle"
            aria-expanded={showBreakdown}
            rightSection={showBreakdown ? <IconChevronUp aria-hidden /> : <IconChevronDown aria-hidden />}
            mt={6}
            onClick={() => setShowBreakdown(!showBreakdown)}
          >
            {showBreakdown ? "Hide breakdown" : "Show exact breakdown"}
          </Button>
          {showBreakdown && (
            <Stack gap={3} mt={6} pt={6} style={{ borderTop: "1px solid var(--wb-rule)" }}>
              <Group justify="space-between">
                <Text size="xs">Current bank, mobile banking &amp; cash</Text>
                <Text size="xs" fw={500}>
                  {fmtMoney(g.liquid_total_minor, cur, hidden)}
                </Text>
              </Group>
              {g.unassigned_net_outflow_minor !== 0 && (
                <Group justify="space-between">
                  <Text size="xs" c={g.unassigned_net_outflow_minor > 0 ? "warning" : "success"}>
                    {g.unassigned_net_outflow_minor > 0 ? "− Unassigned spends" : "+ Unassigned inflows"}
                  </Text>
                  <Text size="xs">
                    {g.unassigned_net_outflow_minor > 0 ? "−" : "+"}
                    {fmtMoney(Math.abs(g.unassigned_net_outflow_minor), cur, hidden)}
                  </Text>
                </Group>
              )}
              <Group justify="space-between">
                <Text size="xs">− Non-card bills through {d.month} &amp; card reserves</Text>
                <Text size="xs">−{fmtMoney(g.unpaid_bills_this_month_minor, cur, hidden)}</Text>
              </Group>
              <Text size="xs" c="dimmed">
                Per card: current debt or scheduled payments due through {d.month}, whichever is higher.
              </Text>
              <Group justify="space-between">
                <Text size="xs">− Planned spending for {d.month}</Text>
                <Text size="xs">−{fmtMoney(g.planned_this_month_minor, cur, hidden)}</Text>
              </Group>
              <Group justify="space-between">
                <Text size="xs">− Money you owe</Text>
                <Text size="xs">−{fmtMoney(g.i_owe_minor, cur, hidden)}</Text>
              </Group>
              <Group justify="space-between">
                <Text size="xs">− Remaining savings target for {d.month}</Text>
                <Text size="xs">−{fmtMoney(g.remaining_savings_target_minor, cur, hidden)}</Text>
              </Group>
              {g.earmarked_liquid_minor > 0 && (
                <Group justify="space-between">
                  <Text size="xs">− Earmarked goal savings</Text>
                  <Text size="xs">−{fmtMoney(g.earmarked_liquid_minor, cur, hidden)}</Text>
                </Group>
              )}
              {g.early_salary_ringfenced_minor > 0 && (
                <Group justify="space-between">
                  <Text size="xs" c="success">
                    − Income set aside for months after {d.month}
                  </Text>
                  <Text size="xs">−{fmtMoney(g.early_salary_ringfenced_minor, cur, hidden)}</Text>
                </Group>
              )}
            </Stack>
          )}
        </Paper>

        {/* 2. Money Locations */}
        <Paper withBorder p="md" radius="md">
          <Group justify="space-between" mb={6}>
            <Text size="xs" fw={600} tt="uppercase" c="dimmed">
              Current balances
            </Text>
            {d.locations.unassigned_count > 0 && (
              <Button variant="light" color="warning" onClick={showUnassigned}>
                {d.locations.unassigned_count} unassigned
              </Button>
            )}
          </Group>
          <Stack gap={4}>
            <Group justify="space-between">
              <Text size="sm">Bank</Text>
              <Text size="sm" fw={600}>
                {fmtMoney(d.locations.bank_minor, cur, hidden)}
              </Text>
            </Group>
            <Group justify="space-between">
              <Text size="sm">Mobile Banking</Text>
              <Text size="sm" fw={600}>
                {fmtMoney(d.locations.mfs_minor, cur, hidden)}
              </Text>
            </Group>
            <Group justify="space-between">
              <Text size="sm">Cash</Text>
              <Text size="sm" fw={600}>
                {fmtMoney(d.locations.cash_minor, cur, hidden)}
              </Text>
            </Group>
            {d.locations.savings_minor > 0 && (
              <Group justify="space-between">
                <Text size="sm" c="success">
                  Savings / DPS
                </Text>
                <Text size="sm" fw={600} c="success">
                  {fmtMoney(d.locations.savings_minor, cur, hidden)}
                </Text>
              </Group>
            )}
            {g.credit_card_debt_minor > 0 && (
              <Group justify="space-between">
                <Text size="sm" c="danger">
                  Credit Card owed
                </Text>
                <Text size="sm" fw={600} c="danger">
                  {fmtMoney(g.credit_card_debt_minor, cur, hidden)}
                </Text>
              </Group>
            )}
          </Stack>
        </Paper>

        {/* 3. Month Cashflow & Burn Pace */}
        <Paper withBorder p="md" radius="md">
          <Text size="xs" fw={600} tt="uppercase" c="dimmed" mb={6}>
            {d.month} Cashflow &amp; Pace
          </Text>
          <Stack gap={4}>
            <Group justify="space-between">
              <Text size="sm">Income</Text>
              <Text size="sm" fw={600} c="success">
                +{fmtMoney(g.month_income_minor, cur, hidden)}
              </Text>
            </Group>
            <Group justify="space-between">
              <Text size="sm">Spent</Text>
              <Text size="sm" fw={600} c="danger">
                −{fmtMoney(g.month_expense_minor, cur, hidden)}
              </Text>
            </Group>
            <Group justify="space-between">
              <Text size="sm">Daily burn rate</Text>
              <Text size="sm" fw={600}>
                {fmtMoney(g.daily_burn_rate_minor, cur, hidden)}/d
              </Text>
            </Group>
            {g.projected_savings_breach_date && (
              <Text size="xs" c="warning" mt={2}>
                At this pace, dips into savings ~{g.projected_savings_breach_date}. Cap at{" "}
                {fmtMoney(g.required_daily_cap_minor, cur, hidden)}/d.
              </Text>
            )}
          </Stack>
        </Paper>

        {/* 4. Savings Target & 100k Goal */}
        <Paper withBorder p="md" radius="md">
          <Group justify="space-between" mb={4}>
            <Text size="xs" fw={600} tt="uppercase" c="dimmed">
              Savings ({d.month})
            </Text>
            <Button variant="subtle" onClick={() => open({ kind: "target" })}>
              {g.monthly_savings_is_override ? "Edit override" : "Override"}
            </Button>
          </Group>
          <Text size="sm" fw={600}>
            {fmtMoney(g.saved_this_month_minor, cur, hidden)} / {fmtMoney(g.monthly_savings_target_minor, cur, hidden)}
          </Text>
          <Progress
            mt={6}
            mb={8}
            color="success"
            value={
              hidden
                ? 0
                : g.monthly_savings_target_minor > 0
                  ? Math.min(100, Math.round((g.saved_this_month_minor / g.monthly_savings_target_minor) * 100))
                  : 0
            }
          />
          {d.goals[0] ? (
            <Stack gap={2}>
              <Group justify="space-between">
                <Text size="xs" fw={600}>
                  {goalLabel(d.goals[0], hidden)}
                </Text>
                <Text size="xs" c="success">
                  {hidden ? "••%" : `${d.goals[0].pct}%`}
                </Text>
              </Group>
              <Text size="xs" c="dimmed">
                {fmtMoney(d.goals[0].saved_minor, cur, hidden)} / {fmtMoney(d.goals[0].target_minor, cur, hidden)}
                {d.goals[0].planned_eta_month ? ` · ETA ${d.goals[0].planned_eta_month}` : ""}
              </Text>
              <ContributeButton goal={d.goals[0]} open={open} />
            </Stack>
          ) : (
            <Button variant="light" leftSection={<IconPlus aria-hidden />} onClick={() => open({ kind: "goal" })}>
              Add goal
            </Button>
          )}
        </Paper>
      </SimpleGrid>

      {/* Coaching Insights Banner */}
      {g.explanations.length > 0 && (
        <Alert color={statusColor} variant="light" mb="md" title="Financial pulse">
          <Stack gap={3}>
            {g.explanations.map((line) => (
              <Text key={line} size="sm">
                • {maskMoneyText(line, cur, hidden)}
              </Text>
            ))}
          </Stack>
        </Alert>
      )}
    </>
  );
}
