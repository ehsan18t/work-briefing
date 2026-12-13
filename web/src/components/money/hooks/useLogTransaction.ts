import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { api } from "../../../api";
import { fmtMoney, maskMoneyText } from "../formatMoney";
import { accountOptions, categoryOptions } from "../moneyOptions";
import type { LogTransactionFields, LogTransactionModalProps } from "../types/MoneyForms";
import { useInvalidateMoney } from "./useInvalidateMoney";
import { useMoneyPosting } from "./useMoneyPosting";

export function useLogTransaction({ onClose, accounts, categories, currency, hidden }: LogTransactionModalProps) {
  const form = useForm<LogTransactionFields>({
    initialValues: {
      kind: "expense",
      amount: "",
      fee: "",
      account: null,
      toAccount: null,
      category: "Food & Dining",
      merchant: "",
      note: "",
      tags: [],
      occurredOn: "",
      budgetMonth: "",
      splitPeople: [],
    },
  });
  const {
    kind,
    amount,
    fee,
    account,
    toAccount,
    category,
    merchant,
    note,
    tags,
    occurredOn,
    budgetMonth,
    splitPeople,
  } = form.values;

  const invalidate = useInvalidateMoney();

  const accOptions = accountOptions(accounts);
  const catOptions = categoryOptions(categories, kind === "income" ? "income" : "expense");

  const posting = useMoneyPosting({
    post: async (body) => {
      const res = await api.moneyLogTransaction(body);
      if (
        !res?.transaction?.id ||
        res.transaction.kind !== body.kind ||
        !Number.isFinite(res.transaction.amount_minor)
      ) {
        throw new Error("The server did not return a transaction receipt.");
      }
      return res;
    },
    invalidate,
    onClose,
    onReceipt: (res) => {
      notifications.show({
        color: "success",
        title: `Logged ${res.transaction.kind}`,
        message: res.pulse
          ? maskMoneyText(res.pulse, currency, hidden)
          : `${fmtMoney(res.transaction.amount_minor, currency, hidden)} recorded.`,
        autoClose: 6000,
      });
      if (res.duplicate_warning) {
        notifications.show({
          color: "warning",
          title: "Possible duplicate",
          message: maskMoneyText(res.duplicate_warning, currency, hidden),
        });
      }
    },
    onError: (err) =>
      notifications.show({
        color: "danger",
        title: "Transaction not confirmed",
        message: maskMoneyText(err.message, currency, hidden),
      }),
  });
  const cash = accounts.filter((a) => !a.archived && a.type === "cash");
  const defaultCash = cash.length === 1 && cash[0]?.id !== account ? cash[0] : undefined;
  const destination = toAccount ?? defaultCash?.id;
  const validSource = accOptions.some((option) => option.value === account);
  const validDestination = destination !== account && accOptions.some((option) => option.value === destination);
  const canSubmit =
    posting.uncertain || (Number(amount) > 0 && (kind !== "transfer" || (validSource && validDestination)));

  function submit() {
    if (!canSubmit) return;
    posting.submit({
      kind,
      amount: Number(amount),
      ...(kind === "transfer" && fee !== "" && Number(fee) > 0 ? { fee: Number(fee) } : {}),
      ...(account ? { account_id: account } : {}),
      ...(kind === "transfer" ? { to_account_id: destination } : {}),
      ...(kind !== "transfer" ? { category: category || "Other" } : {}),
      merchant,
      note,
      tags,
      ...(occurredOn ? { occurred_on: occurredOn } : {}),
      ...(kind === "income" && budgetMonth ? { budget_month: budgetMonth } : {}),
      ...(kind === "expense" && splitPeople.length > 0
        ? { split_with: splitPeople.map((person) => ({ person })) }
        : {}),
    });
  }

  function changeKind(next: LogTransactionFields["kind"]) {
    form.setValues({
      kind: next,
      category: next === "income" ? "Salary" : "Food & Dining",
      ...(next !== "income" ? { budgetMonth: "" } : {}),
    });
  }

  return {
    form,
    kind,
    accOptions,
    catOptions,
    posting,
    submit,
    canSubmit,
    changeKind,
    defaultCash,
    validSource,
    validDestination,
  };
}
