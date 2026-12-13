import { useTabsContext } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { MoneyTransactionView } from "../../../../../shared/types";
import { api } from "../../../api";
import { maskMoneyText } from "../../../components/money/MoneyModals";
import type { Filters, MoneyView } from "../types/money";
import { useMoneyConfirm } from "./useMoneyConfirm";
import { useMoneyFeedback } from "./useMoneyFeedback";
import { usePendingMoneyRows } from "./usePendingMoneyRows";

const PAGE_SIZE = 150;
const MAX_RESULTS = 2000;

export function transactionLabel(t: MoneyTransactionView, hidden: boolean): string {
  if (hidden && t.planned_expense_id) return `Plan ${t.planned_expense_id}`;
  if (hidden && t.goal_id) return `Goal ${t.goal_id}`;
  return t.merchant || t.category;
}

function undoDescription(t: MoneyTransactionView, { data, hidden }: MoneyView): string {
  // The amount masker reads three-letter prefixes followed by digits as currency.
  const split = hidden ? t.split_group_id?.replace(/^SPL-/, "#") : t.split_group_id;
  const iou = hidden ? t.iou_id?.replace(/^IOU-/, "IOU #") : t.iou_id;
  if (split && iou) {
    return `${t.id} is a share of split ${split} (${iou}). You can’t undo a single share. Undo the original split instead.`;
  }

  const effects: string[] = [];
  if (t.bill_id) {
    effects.push(
      `Bill ${t.bill_id}: undoing the latest payment may restore the previous due date, payment details or estimate.`,
    );
  }
  if (t.planned_expense_id) {
    effects.push(
      `Plan ${t.planned_expense_id}: subtract this payment and update the status. Cancelled plans stay cancelled.`,
    );
  }
  if (t.goal_id) effects.push(`Goal ${t.goal_id}: remove the linked savings contribution.`);
  if (split) {
    effects.push(`Split ${split}: remove the linked shares and cancel their IOUs. Undo any repayments first.`);
  }
  if (iou) {
    const matches = data.people.flatMap((person) => person.items).filter((item) => item.id === t.iou_id);
    const source = matches.length === 1 ? matches[0]?.source_tx_id : null;
    if (source === t.id) effects.push(`${iou}: cancel this IOU. Undo any repayments first.`);
    else if (source) effects.push(`${iou}: reverse this repayment.`);
    else effects.push(`${iou}: the available details don’t show whether this cancels the IOU or reverses a repayment.`);
  }

  const label = hidden && effects.length ? "" : ` (${transactionLabel(t, hidden)})`;
  const removal = `This removes ${t.id}${label} from ${t.occurred_on} and reverses its effects on the ledger.`;
  return effects.length ? `${removal} Linked changes if verified: ${effects.join(" ")}` : removal;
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
  const deleteTx = usePendingMoneyRows("undoTransaction", {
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

  const assignTx = usePendingMoneyRows("assignAccount", {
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
    confirm("Undo transaction?", "Undo transaction", undoDescription(t, { data, hidden }), () => deleteTx.mutate(t.id));
  }
  return { confirmation, undoTransaction, txList, loadMore, deleteTx, assignTx, errText };
}
