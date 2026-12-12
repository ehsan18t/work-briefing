import type {
  MoneyAccountView,
  MoneyBillView,
  MoneyIouView,
  MoneyPlannedExpenseView,
  MoneySavingsGoalView,
  MoneySummary,
} from "../../../../../shared/types";

import type { useTransactionFilters } from "../hooks/useTransactionFilters";

export type MoneyView = { data: MoneySummary; hidden: boolean };
export type MoneyDialog =
  | { kind: "log" | "afford" | "bill" | "plan" | "iou" | "account" | "goal" | "target" }
  | { kind: "contribute"; item: MoneySavingsGoalView }
  | { kind: "reconcile"; item: MoneyAccountView }
  | { kind: "payBill"; item: MoneyBillView }
  | { kind: "payPlan"; item: MoneyPlannedExpenseView }
  | { kind: "settle" | "forgive"; item: MoneyIouView };
export type OpenDialog = (dialog: MoneyDialog) => void;
export type ModalState = {
  active: MoneyDialog | null;
  close: () => void;
  closeAndCheck: (checkLedger?: boolean) => void;
};

export type Filters = ReturnType<typeof useTransactionFilters>;
export type DialogProps = MoneyView & { onClose: () => void };
export type PaymentProps = DialogProps & { item: MoneyPlannedExpenseView };
export type SettlementProps = DialogProps & { item: MoneyIouView };
