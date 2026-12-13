import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../../api";
import { accountOptions, categoryOptions } from "../moneyOptions";
import type { SaveBillFields, SaveBillModalProps } from "../types/MoneyForms";
import { useInvalidateMoney } from "./useInvalidateMoney";

export function useSaveBill({ onClose, accounts, categories }: SaveBillModalProps) {
  const form = useForm<SaveBillFields>({
    initialValues: {
      name: "",
      amount: "",
      amountKind: "fixed",
      category: "Utilities & Bills",
      cycle: "monthly",
      dueDay: 10,
      softDueDay: "",
      account: null,
      payToCard: null,
      status: "active",
      autoPay: false,
    },
  });
  const { name, amount, amountKind, category, cycle, dueDay, softDueDay, account, payToCard, status, autoPay } =
    form.values;

  const invalidate = useInvalidateMoney();

  const sameAccount = !!account && account === payToCard;
  const accOptions = accountOptions(accounts).filter((option) => option.value !== payToCard);
  const cardOptions = accounts
    .filter((a) => !a.archived && a.type === "credit_card")
    .map((a) => ({ value: a.id, label: a.name, disabled: a.id === account }));
  const catOptions = categoryOptions(categories);

  const mut = useMutation({
    mutationFn: () =>
      api.moneySaveBill({
        name,
        amount: amount === "" ? 0 : Number(amount),
        amount_kind: amountKind,
        category: category || "Utilities & Bills",
        cycle: cycle || "monthly",
        due_day: Number(dueDay) || 1,
        ...(softDueDay !== "" ? { soft_due_day: Number(softDueDay) } : {}),
        ...(account ? { account_id: account } : {}),
        ...(payToCard ? { pay_to_account_id: payToCard } : {}),
        status: status || "active",
        auto_pay: autoPay,
      }),
    onSuccess: () => {
      invalidate();
      notifications.show({ color: "success", message: `Saved bill "${name}".` });
      form.reset();
      onClose();
    },
    onError: (err: Error) =>
      notifications.show({ color: "danger", title: "Could not save bill", message: err.message }),
  });

  const submit = () => {
    if (sameAccount) return;
    mut.mutate();
  };

  return {
    form,
    amount,
    amountKind,
    accOptions,
    cardOptions,
    catOptions,
    sameAccount,
    pending: mut.isPending,
    submit,
    name,
  };
}
