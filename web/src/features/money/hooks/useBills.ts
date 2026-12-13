import { useTabsContext } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useQuery } from "@tanstack/react-query";
import type { MoneyBillView, MoneyPlannedExpenseView } from "../../../../../shared/types";
import { api } from "../../../api";
import { planLabel } from "../../../components/money/formatMoney";
import type { MoneyView } from "../types/money";
import { useMoneyConfirm } from "./useMoneyConfirm";
import { useMoneyFeedback } from "./useMoneyFeedback";
import { usePendingMoneyRows } from "./usePendingMoneyRows";

export function useBills({ data, hidden }: MoneyView) {
  const { confirm, confirmation } = useMoneyConfirm(data.currency, hidden);
  const { value } = useTabsContext();
  const { invalidate, errText } = useMoneyFeedback(data.currency, hidden);
  const allPlannedQuery = useQuery({
    queryKey: ["money", "planned", "open"],
    queryFn: () => api.moneyPlanned(false),
    enabled: value === "bills",
  });
  const snoozeBillMut = usePendingMoneyRows("snoozeBill", {
    mutationFn: (id: string) => api.moneySnoozeBill(id, 2),
    onSuccess: (res) => {
      invalidate();
      notifications.show({
        color: "accent",
        message: `Snoozed ${res.bill.name} (${res.bill.next_soft_due_date ? `soft -> ${res.bill.next_soft_due_date}` : `due -> ${res.bill.next_due_date}`}).`,
      });
    },
    onError: (e: Error) => notifications.show({ color: "danger", title: "Snooze failed", message: errText(e) }),
  });

  const toggleBillStatusMut = usePendingMoneyRows("toggleBill", {
    mutationFn: (b: MoneyBillView) => api.moneySaveBill({ status: b.status === "paused" ? "active" : "paused" }, b.id),
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "accent", message: `${res.bill.name} is now ${res.bill.status}.` });
    },
    onError: (e: Error) => notifications.show({ color: "danger", title: "Failed", message: errText(e) }),
  });

  const deleteBillMut = usePendingMoneyRows("deleteBill", {
    mutationFn: (id: string) => api.moneyDeleteBill(id),
    onSuccess: () => {
      invalidate();
      notifications.show({ color: "neutral", message: "Bill deleted." });
    },
    onError: (e: Error) => notifications.show({ color: "danger", title: "Delete failed", message: errText(e) }),
  });
  const cancelPlannedMut = usePendingMoneyRows("cancelPlan", {
    mutationFn: (id: string) => api.moneyCancelPlanned(id),
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "neutral", message: `Cancelled "${planLabel(res.planned, hidden)}".` });
    },
    onError: (e: Error) => notifications.show({ color: "danger", title: "Cancel failed", message: errText(e) }),
  });
  const planned = allPlannedQuery.data?.planned;
  const plansComplete = planned != null && allPlannedQuery.isSuccess && allPlannedQuery.fetchStatus === "idle";
  const plannedList = planned ?? [
    ...data.previous_month_unfinished_planned,
    ...data.planned_this_month,
    ...data.planned_next_month,
    ...data.planned_undated,
  ];
  function deleteBill(b: MoneyBillView) {
    confirm("Delete recurring bill?", "Delete bill", `“${b.name}” will be removed from your recurring bills.`, () =>
      deleteBillMut.mutate(b.id),
    );
  }
  function cancelPlanned(p: MoneyPlannedExpenseView) {
    confirm(
      "Cancel planned expense?",
      "Cancel expense",
      `“${planLabel(p, hidden)}” will be removed from your open plans.`,
      () => cancelPlannedMut.mutate(p.id),
    );
  }
  return {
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
  };
}
