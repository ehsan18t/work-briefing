import { useTabsContext } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { MoneyTransactionView } from "../../../../../shared/types";
import { api } from "../../../api";
import { maskMoneyText } from "../../../components/money/MoneyModals";
import type { Filters, MoneyView } from "../types/money";
import { useMoneyConfirm } from "./useMoneyConfirm";
import { useMoneyFeedback } from "./useMoneyFeedback";

export function useTransactions({ data, hidden }: MoneyView, filters: Filters) {
  const { confirm, confirmation } = useMoneyConfirm(data.currency, hidden);
  const { value } = useTabsContext();
  const { invalidate, errText } = useMoneyFeedback(data.currency, hidden);
  const { txQuery, txKind, txUnassignedOnly, params } = filters;
  const txList = useQuery({
    queryKey: [
      "money",
      "transactions",
      params.month ?? "all",
      txQuery,
      txKind,
      params.account ?? null,
      txUnassignedOnly,
    ],
    queryFn: () => api.moneyTransactions({ ...params, limit: 150 }),
    enabled: value === "transactions",
  });
  const deleteTx = useMutation({
    mutationFn: (id: string) => api.moneyDeleteTransaction(id),
    onSuccess: (res) => {
      invalidate();
      notifications.show({
        color: "success",
        title: "Transaction undone",
        message: res.reversed.length ? `Reversed: ${res.reversed.join(", ")}` : `${res.deleted.id} removed.`,
      });
    },
    onError: (e: Error) => notifications.show({ color: "danger", title: "Failed", message: errText(e) }),
  });

  const assignTx = useMutation({
    mutationFn: ({ id, account }: { id: string; account: string }) => api.moneyAssignAccounts([{ id, account }]),
    onSuccess: (res) => {
      invalidate();
      if (res.errors.length > 0) {
        notifications.show({
          color: "danger",
          title: "Assignment failed",
          message: maskMoneyText(res.errors[0]?.error ?? "Failed.", data.currency, hidden),
        });
        return;
      }
      notifications.show({ color: "success", message: "Account assigned." });
    },
    onError: (e: Error) => notifications.show({ color: "danger", title: "Failed", message: errText(e) }),
  });
  function undoTransaction(t: MoneyTransactionView) {
    confirm(
      "Undo transaction?",
      "Undo transaction",
      `This removes ${t.id} (${t.merchant || t.category}) from ${t.occurred_on} and reverses its effects on the ledger.`,
      () => deleteTx.mutate(t.id),
    );
  }
  return { confirmation, undoTransaction, txList, deleteTx, assignTx, errText };
}
