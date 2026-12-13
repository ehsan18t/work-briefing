import { notifications } from "@mantine/notifications";
import { useState } from "react";
import { api } from "../../../api";
import { maskMoneyText } from "../formatMoney";
import { paymentAmount } from "../paymentAmount";
import type { PayBillModalProps } from "../types/MoneyForms";
import { useInvalidateMoney } from "./useInvalidateMoney";
import { useMoneyPosting } from "./useMoneyPosting";

export function usePayBill({ bill, accountOptions, onClose, currency, hidden }: PayBillModalProps) {
  // The parent supplies the bill the user clicked, not a live query result that can advance underneath them.
  const defaultAmount = bill.expected_amount_minor / 100;
  const [amount, setAmount] = useState<number | string>(!hidden && defaultAmount ? defaultAmount : "");
  const [account, setAccount] = useState(bill.account_id);
  const invalidate = useInvalidateMoney();
  const posting = useMoneyPosting({
    post: async (body) => {
      const res = await api.moneyPayBill(bill.id, body);
      // An empty/truncated acknowledgment is not a receipt, even if its HTTP status was 2xx.
      const stale = res?.already_handled === true && res.transaction_id === null;
      const paid = !res?.already_handled && typeof res?.transaction_id === "string" && !!res.transaction_id;
      if (res?.bill?.id !== bill.id || !res.bill.next_due_date || (!stale && !paid)) {
        throw new Error("The server did not return a payment receipt.");
      }
      return res;
    },
    invalidate,
    onClose,
    onReceipt: (res) => {
      if (res.already_handled) {
        notifications.show({
          color: "accent",
          title: "Bill already handled",
          message: `No new payment recorded for ${bill.name} due ${bill.next_due_date}. Next due ${res.bill.next_due_date}.`,
        });
        return;
      }
      notifications.show({
        color: "success",
        title: `Paid ${res.bill.name}`,
        message:
          res.price_jump_pct && !hidden
            ? `Next due ${res.bill.next_due_date}. Note: ${res.price_jump_pct > 0 ? "+" : ""}${res.price_jump_pct}% vs previous.`
            : `Next due ${res.bill.next_due_date}.`,
      });
    },
    onError: (err) =>
      notifications.show({
        color: "danger",
        title: "Payment not confirmed",
        message: maskMoneyText(err.message, currency, hidden),
      }),
  });
  const amountPaid = paymentAmount(amount);
  const sourceRequired = !!bill.pay_to_account_id;
  const sourceOptions = sourceRequired
    ? accountOptions.filter((option) => option.value !== bill.pay_to_account_id)
    : accountOptions;
  const invalidAccount = account ? !sourceOptions.some((option) => option.value === account) : sourceRequired;
  const invalidAmount = amount !== "" && amountPaid === null;
  const canSubmit = posting.uncertain || (amountPaid !== null && !invalidAccount);

  const submit = () => {
    if (!canSubmit) return;
    posting.submit({ amount: amountPaid, account_id: account ?? "", expected_due_date: bill.next_due_date });
  };

  return {
    amount,
    setAmount,
    setAccount,
    posting,
    canSubmit,
    invalidAmount,
    sourceRequired,
    sourceOptions,
    invalidAccount,
    submit,
    account,
  };
}
