import { ActionIcon, Badge, Group, Progress, SimpleGrid, Stack, Text, Tooltip } from "@mantine/core";
import { IconArchive, IconScale } from "@tabler/icons-react";
import { fmtMoney, goalLabel } from "../../components/money/formatMoney";
import { ConfirmDialog } from "../../design-system/composites/dialogs/ConfirmDialog";
import { CategoryBudgets } from "./CategoryBudgets";
import { ContributeButton } from "./ContributeButton";
import { useAccounts } from "./hooks/useAccounts";
import styles from "./Money.module.css";
import { MoneySection } from "./MoneySection";
import type { MoneyView, OpenDialog } from "./types/money";

export function Accounts({ data: d, hidden, open }: MoneyView & { open: OpenDialog }) {
  const cur = d.currency;
  const activeAccounts = d.accounts.filter((a) => !a.archived);
  const { confirmation, archiveAccMut, archiveAccount } = useAccounts({ data: d, hidden });
  return (
    <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
      {/* Accounts */}
      <MoneySection title="Accounts" label="Add account" onAdd={() => open({ kind: "account" })}>
        <Stack gap="xs">
          {activeAccounts.map((a) => (
            <div key={a.id} className={styles.item}>
              <div className={styles.accountRow}>
                <div>
                  <Group gap={6}>
                    <Text fw={600} size="sm">
                      {a.name}
                    </Text>
                    <Badge size="xs" variant="light">
                      {a.type}
                    </Badge>
                  </Group>
                  {a.earmarked_minor > 0 && (
                    <Text size="xs" c="success">
                      Earmarked: {fmtMoney(a.earmarked_minor, cur, hidden)} · Free:{" "}
                      {fmtMoney(a.available_minor, cur, hidden)}
                    </Text>
                  )}
                </div>
                <Text fw={700} size="sm">
                  {fmtMoney(a.balance_minor, cur, hidden)}
                </Text>
                <Group gap={0} wrap="nowrap" className={styles.accountActions}>
                  <Tooltip label="Reconcile actual balance">
                    <ActionIcon
                      variant="subtle"
                      aria-label={`Reconcile ${a.name}`}
                      onClick={() => open({ kind: "reconcile", item: a })}
                    >
                      <IconScale size={17} />
                    </ActionIcon>
                  </Tooltip>
                  <Tooltip label="Archive account">
                    <ActionIcon
                      variant="subtle"
                      color="neutral"
                      loading={archiveAccMut.isPending && archiveAccMut.variables === a.id}
                      onClick={() => archiveAccount(a)}
                      aria-label={`Archive ${a.name}`}
                    >
                      <IconArchive size={17} />
                    </ActionIcon>
                  </Tooltip>
                </Group>
              </div>
            </div>
          ))}
        </Stack>
      </MoneySection>

      {/* Savings Goals & Category Budgets */}
      <Stack gap="md">
        <MoneySection title="Savings goals" label="Add goal" onAdd={() => open({ kind: "goal" })}>
          {d.goals.length === 0 ? (
            <Text size="sm" c="dimmed">
              Create a goal like &quot;Emergency fund&quot; to track progress &amp; live ETA.
            </Text>
          ) : (
            <Stack gap="sm">
              {d.goals.map((goal) => (
                <div key={goal.id} className={styles.item}>
                  <Group justify="space-between" mb={4}>
                    <Text fw={600} size="sm">
                      {goalLabel(goal, hidden)}
                    </Text>
                    <Badge color="success" variant="light" size="sm">
                      {hidden ? "••%" : `${goal.pct}%`}
                    </Badge>
                  </Group>
                  <Progress value={hidden ? 0 : goal.pct} color="success" mb={6} />
                  <Text size="xs">
                    {fmtMoney(goal.saved_minor, cur, hidden)} / {fmtMoney(goal.target_minor, cur, hidden)} (
                    {fmtMoney(goal.remaining_minor, cur, hidden)} left)
                  </Text>
                  <Text size="xs" c="dimmed" mt={2}>
                    {goal.planned_eta_month
                      ? `Planned finish · ${goal.planned_eta_month}`
                      : "Set a monthly target for a finish date."}
                    {goal.actual_eta_month ? ` · At your current pace · ${goal.actual_eta_month}` : ""}
                  </Text>
                  <ContributeButton goal={goal} open={open} />
                </div>
              ))}
            </Stack>
          )}
        </MoneySection>
        <CategoryBudgets data={d} hidden={hidden} />
      </Stack>
      {confirmation && <ConfirmDialog {...confirmation} />}
    </SimpleGrid>
  );
}
