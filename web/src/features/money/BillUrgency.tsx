import { Badge } from "@mantine/core";
import type { MoneyBillView } from "../../../../shared/types";

const urgencyBadges = {
  overdue: <Badge color="danger">Overdue</Badge>,
  hard_due: <Badge color="danger">Hard deadline today</Badge>,
  soft_due: <Badge color="warning">Soft deadline</Badge>,
  soon: (
    <Badge color="warning" variant="light">
      Due soon
    </Badge>
  ),
  ok: (
    <Badge color="neutral" variant="light" size="sm">
      Upcoming
    </Badge>
  ),
};

export function BillUrgency({ bill }: { bill: MoneyBillView }) {
  if (bill.status === "paused")
    return (
      <Badge color="neutral" variant="light">
        Paused
      </Badge>
    );
  return (
    <>
      {bill.status === "trial" && (
        <Badge color="accent" variant="light">
          Trial
        </Badge>
      )}
      {urgencyBadges[bill.urgency]}
    </>
  );
}
