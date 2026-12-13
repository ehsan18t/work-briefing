import { Badge, Button, Group, SimpleGrid, Stack, Text } from "@mantine/core";
import { IconClockPause, IconX } from "@tabler/icons-react";
import { fmtMoney, planLabel } from "../../components/money/formatMoney";
import { ConfirmDialog } from "../../design-system/composites/dialogs/ConfirmDialog";
import { LoadError } from "../../design-system/composites/layout/LoadError";
import { BillActions } from "./BillActions";
import { BillUrgency } from "./BillUrgency";
import { useBills } from "./hooks/useBills";
import { MarkPaidButton } from "./MarkPaidButton";
import styles from "./Money.module.css";
import { MoneySection } from "./MoneySection";
import type { MoneyView, OpenDialog } from "./types/money";

export function Bills({ data: d, hidden, open }: MoneyView & { open: OpenDialog }) {
  const cur = d.currency;
  const {
    confirmation,
    plannedList,
    plansComplete,
    allPlannedQuery,
    snoozeBillMut,
    toggleBillStatusMut,
    deleteBillMut,
    cancelPlannedMut,
    deleteBill,
    cancelPlanned,
    errText,
  } = useBills({ data: d, hidden });
  return (
    <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
      <MoneySection title="Recurring bills" label="Add bill" onAdd={() => open({ kind: "bill" })}>
        <Stack gap="sm">
          {d.upcoming_bills.length === 0 ? (
            <Text size="sm" c="dimmed">
              No recurring bills configured.
            </Text>
          ) : (
            d.upcoming_bills.map((b) => (
              <div key={b.id} className={styles.item}>
                <Group justify="space-between" align="flex-start" wrap="wrap" gap="xs">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <Group gap={6} wrap="wrap">
                      <Text fw={600} size="sm" style={{ overflowWrap: "anywhere" }}>
                        {b.name}
                      </Text>
                      <BillUrgency bill={b} />
                      {b.amount_kind === "variable" && (
                        <Badge size="xs" variant="outline">
                          Variable
                        </Badge>
                      )}
                    </Group>
                    <Text size="xs" c="dimmed" mt={2}>
                      Hard deadline: {b.next_due_date}
                      {b.next_soft_due_date ? ` · Soft deadline: ${b.next_soft_due_date}` : ""} · {b.cycle}
                    </Text>
                  </div>
                  <Text fw={700} size="sm">
                    {fmtMoney(b.expected_amount_minor, cur, hidden)}
                  </Text>
                </Group>
                <Group gap={0} mt="xs">
                  <MarkPaidButton onClick={() => open({ kind: "payBill", item: b })} />
                  <Button
                    variant="subtle"
                    leftSection={<IconClockPause size={16} aria-hidden />}
                    loading={snoozeBillMut.isPending && snoozeBillMut.variables === b.id}
                    onClick={() => snoozeBillMut.mutate(b.id)}
                  >
                    Snooze 2d
                  </Button>
                  <BillActions
                    name={b.name}
                    paused={b.status === "paused"}
                    toggling={toggleBillStatusMut.isPending && toggleBillStatusMut.variables?.id === b.id}
                    deleting={deleteBillMut.isPending && deleteBillMut.variables === b.id}
                    onToggle={() => toggleBillStatusMut.mutate(b)}
                    onDelete={() => deleteBill(b)}
                  />
                </Group>
              </div>
            ))
          )}
        </Stack>
      </MoneySection>

      <MoneySection
        title={plansComplete ? `Planned expenses (${plannedList.length})` : "Planned expenses"}
        label="Plan expense"
        onAdd={() => open({ kind: "plan" })}
      >
        {allPlannedQuery.error && (
          <LoadError
            title="Could not load all plans"
            message={errText(allPlannedQuery.error)}
            onRetry={() => allPlannedQuery.refetch()}
          />
        )}
        <Stack gap="sm">
          {!plansComplete && (
            <Text role="status" size="sm" c="dimmed">
              {allPlannedQuery.isFetching && "Loading all plans… "}
              {allPlannedQuery.isPaused && "Waiting to reconnect. "}
              {allPlannedQuery.data?.planned
                ? "Previously loaded plans may be out of date."
                : "Summary only. Some plans may be missing."}
            </Text>
          )}
          {plansComplete && plannedList.length === 0 ? (
            <Text size="sm" c="dimmed">
              No planned future expenses yet.
            </Text>
          ) : (
            plannedList.map((p) => (
              <div key={p.id} className={styles.item}>
                <Group justify="space-between" align="flex-start" wrap="wrap" gap="xs">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <Group gap={6} wrap="wrap">
                      <Text fw={600} size="sm" style={{ overflowWrap: "anywhere" }}>
                        {planLabel(p, hidden)}
                      </Text>
                      <Badge size="xs" variant="light">
                        {p.due_date ?? (p.target_month ? `${p.target_month} (TBD)` : "Undated")}
                      </Badge>
                    </Group>
                    <Text size="xs" c="dimmed" mt={2}>
                      {p.category}
                      {p.task_id ? ` · Linked task ${p.task_id}` : ""}
                      {p.paid_minor > 0 ? ` · Paid ${fmtMoney(p.paid_minor, cur, hidden)}` : ""}
                    </Text>
                  </div>
                  <Text fw={700} size="sm">
                    {fmtMoney(p.remaining_minor, cur, hidden)}
                  </Text>
                </Group>
                <Group gap="xs" mt="xs">
                  <MarkPaidButton onClick={() => open({ kind: "payPlan", item: p })} />
                  <Button
                    variant="subtle"
                    color="danger"
                    leftSection={<IconX size={16} aria-hidden />}
                    loading={cancelPlannedMut.isPending && cancelPlannedMut.variables === p.id}
                    onClick={() => cancelPlanned(p)}
                  >
                    Cancel
                  </Button>
                </Group>
              </div>
            ))
          )}
        </Stack>
      </MoneySection>
      {confirmation && <ConfirmDialog {...confirmation} />}
    </SimpleGrid>
  );
}
