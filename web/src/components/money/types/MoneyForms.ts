import type {
  MoneyAccountView,
  MoneyBillView,
  MoneyCategoryView,
  MoneySavingsGoalView,
} from "../../../../../shared/types";

export type Body = Record<string, unknown>;

export type PostingOptions<R> = {
  post: (body: Body) => Promise<R>;
  invalidate: () => void;
  onReceipt: (receipt: R) => void;
  onError: (error: Error) => void;
  onClose: (check: boolean) => void;
};

export type ReconcileAccountModalProps = {
  account: MoneyAccountView;
  onClose: (checkLedger: boolean) => void;
  currency: string;
  hidden: boolean;
};

export type PayBillModalProps = {
  bill: MoneyBillView;
  onClose: () => void;
  accountOptions: { value: string; label: string }[];
  currency: string;
  hidden: boolean;
};

export type LogTransactionModalProps = {
  onClose: (checkLedger: boolean) => void;
  accounts: MoneyAccountView[];
  categories: MoneyCategoryView[];
  currency: string;
  hidden: boolean;
};

export type LogTransactionFields = {
  kind: "expense" | "income" | "transfer" | "refund";
  amount: number | string;
  fee: number | string;
  account: string | null;
  toAccount: string | null;
  category: string | null;
  merchant: string;
  note: string;
  tags: string[];
  occurredOn: string;
  budgetMonth: string;
  splitPeople: string[];
};

export type AffordabilityModalProps = {
  opened: boolean;
  onClose: () => void;
  currency: string;
  hidden: boolean;
  month: string;
};

export type SaveBillModalProps = {
  opened: boolean;
  onClose: () => void;
  accounts: MoneyAccountView[];
  categories: MoneyCategoryView[];
  currency: string;
};

export type SaveBillFields = {
  name: string;
  amount: number | string;
  amountKind: "fixed" | "variable";
  category: string | null;
  cycle: string | null;
  dueDay: number | string;
  softDueDay: number | string;
  account: string | null;
  payToCard: string | null;
  status: string | null;
  autoPay: boolean;
};

export type SavePlannedModalProps = {
  opened: boolean;
  onClose: () => void;
  categories: MoneyCategoryView[];
  currency: string;
  defaultMonth: string;
  hidden: boolean;
};

export type SavePlannedFields = {
  title: string;
  amount: number | string;
  category: string | null;
  targetMonth: string;
  dueDate: string;
  emiMonths: number | string;
  createTask: boolean;
  notes: string;
};

export type RecordIouModalProps = {
  opened: boolean;
  onClose: () => void;
  accounts: MoneyAccountView[];
  currency: string;
};

export type RecordIouFields = {
  person: string;
  direction: "owed_to_me" | "i_owe";
  amount: number | string;
  account: string | null;
  isPreexisting: boolean;
  dueDate: string;
  note: string;
};

export type SaveAccountModalProps = {
  opened: boolean;
  onClose: () => void;
  currency: string;
};

export type SaveAccountFields = {
  name: string;
  type: string | null;
  opening: number | string;
  creditLimit: number | string;
  statementDay: number | string;
  dueDay: number | string;
  aliases: string[];
};

export type ContributeGoalModalProps = {
  goal: MoneySavingsGoalView | null;
  onClose: () => void;
  accounts: MoneyAccountView[];
  currency: string;
  hidden: boolean;
};

export type ContributeGoalFields = {
  kind: "earmark" | "transfer";
  amount: number | string;
  account: string | null;
  toAccount: string | null;
  note: string;
};

export type MoneyActionsProps = {
  onClose: () => void;
  submit: () => void;
  pending: boolean;
  disabled: boolean;
  cancelLabel?: string;
  label: string;
};
