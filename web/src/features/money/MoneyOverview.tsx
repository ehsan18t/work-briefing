import { Alert, Badge, Button, Group, SimpleGrid, Stack, Text } from "@mantine/core";
import { fmtMoney, planLabel } from "../../components/money/formatMoney";
import { BillUrgency } from "./BillUrgency";
import { useOverview } from "./hooks/useOverview";
import { MarkPaidButton } from "./MarkPaidButton";
import { MoneyForecast } from "./MoneyForecast";
import { MoneySection } from "./MoneySection";
import { MoneySummaryCards } from "./MoneySummaryCards";
import { SpendingBreakdown } from "./SpendingBreakdown";
import type { MoneyView, OpenDialog } from "./types/money";

export function MoneyOverview({
  data: d,
  hidden,
  open,
  showUnassigned,
}: MoneyView & { open: OpenDialog; showUnassigned: () => void }) {
  const { rolloverMut, showBreakdown, setShowBreakdown } = useOverview({ data: d, hidden });
  const cur = d.currency;
  return (
    <>
      {!d.accounts.some((account) => !account.archived) && (
        <Alert color="accent" mb="md" title="Add your first account">
          <Group justify="space-between" align="center" wrap="wrap">
            <Text size="sm">Starting balances for bank, mobile banking and cash accounts don’t count as income.</Text>
            <Button onClick={() => open({ kind: "account" })}>Add first account</Button>
          </Group>
        </Alert>
      )}

      {d.previous_month_unfinished_planned.length > 0 && (
        <Alert color="warning" variant="light" mb="md" title="Unfinished planned expenses from earlier months">
          <Group justify="space-between" align="center" wrap="wrap">
            <Text size="sm">
              {d.previous_month_unfinished_planned.length} planned spend(s) from previous months weren&apos;t paid yet:{" "}
              {d.previous_month_unfinished_planned.map((p) => planLabel(p, hidden)).join(", ")}.
            </Text>
            <Button
              variant="light"
              color="warning"
              onClick={() => rolloverMut.mutate()}
              loading={rolloverMut.isPending}
            >
              Roll over to {d.month}
            </Button>
          </Group>
        </Alert>
      )}
      <MoneySummaryCards
        data={d}
        hidden={hidden}
        open={open}
        showUnassigned={showUnassigned}
        showBreakdown={showBreakdown}
        setShowBreakdown={setShowBreakdown}
      />
      <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
        {/* Upcoming Bills */}
        <MoneySection title="Upcoming bills" label="Add bill" onAdd={() => open({ kind: "bill" })}>
          {d.upcoming_bills.length === 0 ? (
            <Text size="sm" c="dimmed">
              No recurring bills yet.
            </Text>
          ) : (
            <Stack gap="xs">
              {d.upcoming_bills.slice(0, 8).map((b) => (
                <Group key={b.id} justify="space-between" wrap="wrap" gap="xs">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <Group gap={6} wrap="wrap">
                      <Text size="sm" fw={500} style={{ overflowWrap: "anywhere" }}>
                        {b.name}
                      </Text>
                      <BillUrgency bill={b} />
                    </Group>
                    <Text size="xs" c="dimmed">
                      Hard: {b.next_due_date}
                      {b.next_soft_due_date ? ` · Soft: ${b.next_soft_due_date}` : ""}
                      {b.pay_to_account_name ? ` · Card transfer → ${b.pay_to_account_name}` : ""}
                    </Text>
                  </div>
                  <div className="tw:flex tw:flex-col tw:items-end tw:sm:flex-row tw:sm:items-center tw:sm:gap-2">
                    <Text size="sm" fw={600}>
                      {fmtMoney(b.expected_amount_minor, cur, hidden)}
                    </Text>
                    <MarkPaidButton onClick={() => open({ kind: "payBill", item: b })} />
                  </div>
                </Group>
              ))}
            </Stack>
          )}
        </MoneySection>

        {/* Planned Spends (This & Next Month) */}
        <MoneySection title="Planned spends" label="Plan expense" onAdd={() => open({ kind: "plan" })}>
          {[...d.planned_this_month, ...d.planned_next_month, ...d.planned_undated].length === 0 ? (
            <Text size="sm" c="dimmed">
              No upcoming expenses planned.
            </Text>
          ) : (
            <Stack gap="xs">
              {[...d.planned_this_month, ...d.planned_next_month, ...d.planned_undated].slice(0, 8).map((p) => (
                <Group key={p.id} justify="space-between" wrap="wrap" gap="xs">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <Group gap={6} wrap="wrap">
                      <Text size="sm" fw={500} style={{ overflowWrap: "anywhere" }}>
                        {planLabel(p, hidden)}
                      </Text>
                      <Badge size="xs" variant="light" color={p.target_month === d.month ? "accent" : "neutral"}>
                        {p.due_date ?? (p.target_month ? `${p.target_month} (TBD)` : "Undated")}
                      </Badge>
                    </Group>
                    <Text size="xs" c="dimmed">
                      {p.category}
                      {p.task_id ? ` · Linked ${p.task_id}` : ""}
                    </Text>
                  </div>
                  <div className="tw:flex tw:flex-col tw:items-end tw:sm:flex-row tw:sm:items-center tw:sm:gap-2">
                    <Text size="sm" fw={600}>
                      {fmtMoney(p.remaining_minor, cur, hidden)}
                    </Text>
                    <MarkPaidButton onClick={() => open({ kind: "payPlan", item: p })} />
                  </div>
                </Group>
              ))}
            </Stack>
          )}
        </MoneySection>
        <SpendingBreakdown data={d} hidden={hidden} />
      </SimpleGrid>
      <MoneyForecast data={d} hidden={hidden} />
    </>
  );
}
