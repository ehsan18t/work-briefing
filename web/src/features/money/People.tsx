import { Badge, Button, Group, Stack, Text } from "@mantine/core";
import { fmtMoney, maskMoneyText } from "../../components/money/MoneyModals";
import { SummaryList } from "../../design-system/composites/layout/SummaryList";
import styles from "./Money.module.css";
import { MoneySection } from "./MoneySection";
import type { MoneyView, OpenDialog } from "./types/money";

export function People({ data: d, hidden, open }: MoneyView & { open: OpenDialog }) {
  const g = d.guardrails;
  const cur = d.currency;
  return (
    <MoneySection title="Lending and borrowing" label="Record IOU" onAdd={() => open({ kind: "iou" })}>
      <SummaryList
        items={[
          { label: "Owed to you", value: fmtMoney(g.owed_to_me_minor, cur, hidden) },
          { label: "You owe", value: fmtMoney(g.i_owe_minor, cur, hidden) },
        ]}
      />
      <Text size="xs" c="dimmed" mt="xs" mb="sm">
        Safe-to-Spend excludes money owed to you.
      </Text>
      {d.people.length === 0 ? (
        <Text size="sm" c="dimmed">
          No open IOUs or split receivables.
        </Text>
      ) : (
        <Stack gap="sm">
          {d.people.map((person) => (
            <div key={person.person} className={styles.item}>
              <Group justify="space-between" mb="xs">
                <Text fw={600}>{person.person}</Text>
                <Badge variant="light" color={person.net_minor >= 0 ? "success" : "danger"} size="sm">
                  {person.net_minor >= 0
                    ? `Owes you ${fmtMoney(person.net_minor, cur, hidden)}`
                    : `You owe ${fmtMoney(-person.net_minor, cur, hidden)}`}
                </Badge>
              </Group>
              <Stack gap={6}>
                {person.items.map((item) => (
                  <Group key={item.id} justify="space-between" gap="xs">
                    <Text size="xs">
                      {item.direction === "owed_to_me" ? "Lent" : "Borrowed"}{" "}
                      <strong>{fmtMoney(item.remaining_minor, cur, hidden)}</strong>
                      {item.note ? ` — ${maskMoneyText(item.note, cur, hidden)}` : ""}
                      {item.due_date ? ` (due ${item.due_date})` : ""}
                    </Text>
                    <Group gap={6}>
                      <Button variant="subtle" onClick={() => open({ kind: "settle", item })}>
                        Settle
                      </Button>
                      <Button variant="subtle" color="neutral" onClick={() => open({ kind: "forgive", item })}>
                        Forgive
                      </Button>
                    </Group>
                  </Group>
                ))}
              </Stack>
            </div>
          ))}
        </Stack>
      )}
    </MoneySection>
  );
}
