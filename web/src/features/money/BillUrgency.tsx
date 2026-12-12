import { Badge } from "@mantine/core";
import type { MoneyBillView } from "../../../../shared/types";

export function BillUrgency({ bill: b }: { bill: MoneyBillView }) {
  if (b.status === "paused")
    return (
      <Badge color="neutral" variant="light">
        Paused
      </Badge>
    );
  if (b.status === "trial")
    return (
      <Badge color="accent" variant="light">
        Trial
      </Badge>
    );
  if (b.urgency === "overdue") return <Badge color="danger">Overdue</Badge>;
  if (b.urgency === "hard_due") return <Badge color="danger">Hard deadline today</Badge>;
  if (b.urgency === "soft_due") return <Badge color="warning">Soft deadline</Badge>;
  if (b.urgency === "soon")
    return (
      <Badge color="warning" variant="light">
        Due soon
      </Badge>
    );
  return (
    <Badge color="neutral" variant="light" size="sm">
      Upcoming
    </Badge>
  );
}
