import { notifications } from "@mantine/notifications";
import { useState } from "react";
import { api } from "../../../api";
import { useMoneyPosting } from "../../../components/money/hooks/useMoneyPosting";
import { accountOptions } from "../../../components/money/moneyOptions";
import { paymentAmount } from "../../../components/money/paymentAmount";
import type { SettlementProps } from "../types/money";
import { useMoneyFeedback } from "./useMoneyFeedback";

export function useSettlement({ data, hidden, item, onClose }: SettlementProps) {
  const { invalidate, errText } = useMoneyFeedback(data.currency, hidden);
  const [settleIouAmt, setSettleIouAmt] = useState<number | string>(hidden ? "" : item.remaining_minor / 100);
  const [settleIouAcc, setSettleIouAcc] = useState(item.account_id);

  const posting = useMoneyPosting({
    post: async (body) => {
      const receipt = await api.moneySettleIou(item.id, body);
      if (receipt?.iou?.id !== item.id) throw new Error("The server did not return a payment receipt.");
      return receipt;
    },
    invalidate,
    onClose,
    onReceipt: (res) => {
      notifications.show({ color: "success", message: `Updated IOU with ${res.iou.person} (${res.iou.status}).` });
    },
    onError: (e) => {
      notifications.show({ color: "danger", title: "Repayment not confirmed", message: errText(e) });
    },
  });
  const amount = paymentAmount(settleIouAmt);
  const accSelectData = accountOptions(data.accounts);
  const staleAccount = !!settleIouAcc && !accSelectData.some((option) => option.value === settleIouAcc);
  const invalidAmount = settleIouAmt !== "" && amount === null;
  const canSubmit = posting.uncertain || (amount !== null && !staleAccount);
  const submit = () => {
    if (!canSubmit) return;
    posting.submit({
      amount,
      ...(settleIouAcc ? { account_id: settleIouAcc } : {}),
    });
  };
  return {
    settleIouAmt,
    setSettleIouAmt,
    settleIouAcc,
    setSettleIouAcc,
    posting,
    canSubmit,
    invalidAmount,
    staleAccount,
    accSelectData,
    submit,
  };
}
