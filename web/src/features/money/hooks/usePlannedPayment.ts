import { notifications } from "@mantine/notifications";
import { useState } from "react";
import { api } from "../../../api";
import { planLabel } from "../../../components/money/formatMoney";
import { useMoneyPosting } from "../../../components/money/hooks/useMoneyPosting";
import { paymentAmount } from "../../../components/money/paymentAmount";
import type { PaymentProps } from "../types/money";
import { useMoneyFeedback } from "./useMoneyFeedback";

export function usePlannedPayment({ data, hidden, item, onClose }: PaymentProps) {
  const { invalidate, errText } = useMoneyFeedback(data.currency, hidden);

  const [payPlannedAmt, setPayPlannedAmt] = useState<number | string>(
    hidden || !item.remaining_minor ? "" : item.remaining_minor / 100,
  );
  const [payPlannedAcc, setPayPlannedAcc] = useState(item.account_id);
  const [payPlannedPartial, setPayPlannedPartial] = useState(false);
  const posting = useMoneyPosting({
    post: async (body) => {
      const receipt = await api.moneyPayPlanned(item.id, body);
      if (receipt?.planned?.id !== item.id) throw new Error("The server did not return a payment receipt.");
      return receipt;
    },
    invalidate,
    onClose,
    onReceipt: (res) => {
      notifications.show({
        color: "success",
        message:
          hidden && res.transaction_id === null
            ? "No additional payment was posted."
            : (!hidden && res.message) || `Updated "${planLabel(res.planned, hidden)}" (${res.planned.status}).`,
      });
    },
    onError: (e) => {
      notifications.show({ color: "danger", title: "Payment not confirmed", message: errText(e) });
    },
  });
  const covered = item.remaining_minor === 0;
  const amount = paymentAmount(payPlannedAmt);
  const canSubmit = posting.uncertain || covered || amount !== null;
  const submit = () => {
    if (!canSubmit) return;
    posting.submit({
      ...(covered ? {} : { amount }),
      account_id: payPlannedAcc ?? "",
      partial: !covered && payPlannedPartial,
    });
  };
  return {
    covered,
    canSubmit,
    payPlannedAmt,
    setPayPlannedAmt,
    payPlannedAcc,
    setPayPlannedAcc,
    payPlannedPartial,
    setPayPlannedPartial,
    posting,
    submit,
  };
}
