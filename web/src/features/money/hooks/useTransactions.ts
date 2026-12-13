import { useTabsContext } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import type { MoneyTransactionView } from "../../../../../shared/types";
import { api } from "../../../api";
import { maskMoneyText } from "../../../components/money/MoneyModals";
import type { Filters, MoneyView } from "../types/money";
import { useMoneyConfirm } from "./useMoneyConfirm";
import { useMoneyFeedback } from "./useMoneyFeedback";

const PAGE_SIZE = 150;
const MAX_RESULTS = 2000;

export function transactionLabel(t: MoneyTransactionView, hidden: boolean): string {
  if (hidden && t.planned_expense_id) return `Plan ${t.planned_expense_id}`;
  if (hidden && t.goal_id) return `Goal ${t.goal_id}`;
  return t.merchant || t.category;
}

export function useTransactions({ data, hidden }: MoneyView, filters: Filters) {
  const { confirm, confirmation } = useMoneyConfirm(data.currency, hidden);
  const { value } = useTabsContext();
  const { invalidate, errText } = useMoneyFeedback(data.currency, hidden);
  const { params } = filters;
  const active = value === "transactions";
  const txList = useInfiniteQuery({
    queryKey: ["money", "transactions", active ? params : null],
    enabled: active,
    gcTime: 0,
    // REST returns a prefix, not a cursor or total. Replace it on each expansion.
    maxPages: 1,
    initialPageParam: PAGE_SIZE,
    queryFn: async ({ pageParam, signal }) => {
      const limit = Math.min(pageParam + 1, MAX_RESULTS);
      const { transactions } = await api.moneyTransactions({ ...params, limit });
      signal.throwIfAborted();
      const more = transactions.length > pageParam;
      // Text search post-filters up to twice the limit, so even a short page can miss older matches.
      const sparse = !more && Boolean(params.q.trim());
      const capped = transactions.length === MAX_RESULTS || (sparse && limit * 2 >= MAX_RESULTS);
      const next = more || (sparse && !capped) ? Math.min(pageParam + PAGE_SIZE, MAX_RESULTS) : undefined;
      return { transactions: transactions.slice(0, pageParam), more, capped, next };
    },
    getNextPageParam: (page) => page.next,
  });
  const loadMore = () => txList.fetchNextPage({ cancelRefetch: false });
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
      `This removes ${t.id} (${transactionLabel(t, hidden)}) from ${t.occurred_on} and reverses its effects on the ledger.`,
      () => deleteTx.mutate(t.id),
    );
  }
  return { confirmation, undoTransaction, txList, loadMore, deleteTx, assignTx, errText };
}
