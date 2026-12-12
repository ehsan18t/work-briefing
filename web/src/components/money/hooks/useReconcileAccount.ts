import { notifications } from "@mantine/notifications";
import { useState } from "react";
import { api } from "../../../api";
import { fmtMoney, maskMoneyText } from "../formatMoney";
import type { ReconcileAccountModalProps } from "../types/MoneyForms";
import { useInvalidateMoney } from "./useInvalidateMoney";
import { useMoneyPosting } from "./useMoneyPosting";

export function useReconcileAccount({ account, onClose, currency, hidden }: ReconcileAccountModalProps) {
  const [actual, setActual] = useState<number | string>(hidden ? "" : account.balance_minor / 100);
  const invalidate = useInvalidateMoney();
  const posting = useMoneyPosting({
    post: async (body) => {
      const res = await api.moneyReconcileAccount(account.id, body);
      const adjustment = res?.adjustment;
      const verified =
        res?.delta_minor === 0
          ? adjustment === null
          : Boolean(
              adjustment?.id &&
                adjustment.kind === "adjustment" &&
                adjustment.account_id === account.id &&
                adjustment.amount_minor === res?.delta_minor,
            );
      if (res?.account?.id !== account.id || !Number.isInteger(res.delta_minor) || !verified) {
        throw new Error("The server did not return a reconciliation receipt.");
      }
      return res;
    },
    invalidate,
    onClose,
    onReceipt: (res) =>
      notifications.show({
        color: "success",
        message: res.adjustment
          ? `Reconciled ${res.account.name} (adjustment ${fmtMoney(res.delta_minor, res.account.currency, hidden)}).`
          : `Reconciliation confirmed for ${res.account.name}. No adjustment was needed.`,
      }),
    onError: (err) =>
      notifications.show({
        color: "danger",
        title: "Reconciliation not confirmed",
        message: maskMoneyText(err.message, currency, hidden),
      }),
  });
  const submit = () => posting.submit({ actual_balance: Number(actual) });

  return { actual, setActual, posting, submit };
}
