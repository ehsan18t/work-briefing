import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../../api";
import { accountOptions } from "../moneyOptions";
import { paymentAmount } from "../paymentAmount";
import type { RecordIouFields, RecordIouModalProps } from "../types/MoneyForms";
import { useInvalidateMoney } from "./useInvalidateMoney";
import { useMoneyIntent } from "./useMoneyIntent";

export function useRecordIou({ onClose, accounts }: RecordIouModalProps) {
  const form = useForm<RecordIouFields>({
    initialValues: {
      person: "",
      direction: "owed_to_me",
      amount: "",
      account: null,
      isPreexisting: false,
      dueDate: "",
      note: "",
    },
  });
  const { person, direction, account, isPreexisting, dueDate, note } = form.values;
  const amount = paymentAmount(form.values.amount);
  const invalidAmount = form.values.amount !== "" && amount === null;

  const invalidate = useInvalidateMoney();

  const intent = useMoneyIntent();
  const clearFields = () =>
    form.setValues({ person: "", amount: "", account: null, dueDate: "", note: "", isPreexisting: false });
  const accOptions = accountOptions(accounts);
  const mut = useMutation({
    mutationFn: () =>
      api.moneyRecordIou(
        intent.withKey("record", {
          person,
          direction,
          amount,
          ...(!isPreexisting && account ? { account_id: account } : {}),
          is_preexisting: isPreexisting,
          ...(dueDate ? { due_date: dueDate } : {}),
          note,
        }),
      ),
    onSuccess: () => {
      invalidate();
      notifications.show({ color: "success", message: `Recorded IOU with ${person}.` });
      intent.reset();
      clearFields();
      onClose();
    },
    onError: (err: Error) => {
      intent.failed(err);
      notifications.show({ color: "danger", title: "IOU not confirmed", message: err.message });
    },
  });
  const locked = mut.isPending || intent.uncertain;
  const close = () => {
    if (mut.isPending) return;
    // Leaving an uncertain submission explicitly starts a new draft next time.
    if (intent.uncertain) {
      invalidate(); // Refetch the People ledger before the user starts another IOU.
      clearFields();
    }
    intent.reset();
    onClose();
  };

  const canSubmit = intent.uncertain || (!!person.trim() && amount !== null);
  const submit = () => {
    if (canSubmit && !mut.isPending) mut.mutate();
  };

  return {
    form,
    canSubmit,
    invalidAmount,
    isPreexisting,
    uncertain: intent.uncertain,
    accOptions,
    pending: mut.isPending,
    locked,
    close,
    submit,
  };
}
