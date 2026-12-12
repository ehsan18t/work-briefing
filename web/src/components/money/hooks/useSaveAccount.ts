import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../../api";
import type { SaveAccountFields, SaveAccountModalProps } from "../types/MoneyForms";
import { useInvalidateMoney } from "./useInvalidateMoney";

export function useSaveAccount({ onClose }: SaveAccountModalProps) {
  const form = useForm<SaveAccountFields>({
    initialValues: { name: "", type: "bank", opening: 0, creditLimit: "", statementDay: "", dueDay: "", aliases: [] },
  });
  const { name, type, opening, creditLimit, statementDay, dueDay, aliases } = form.values;

  const invalidate = useInvalidateMoney();

  const mut = useMutation({
    mutationFn: () =>
      api.moneySaveAccount({
        name,
        type: type || "bank",
        opening_balance: opening === "" ? 0 : Number(opening),
        ...(type === "credit_card" && creditLimit !== "" ? { credit_limit: Number(creditLimit) } : {}),
        ...(type === "credit_card" && statementDay !== "" ? { statement_day: Number(statementDay) } : {}),
        ...(type === "credit_card" && dueDay !== "" ? { due_day: Number(dueDay) } : {}),
        aliases,
      }),
    onSuccess: () => {
      invalidate();
      notifications.show({ color: "success", message: `Added account "${name}".` });
      form.reset();
      onClose();
    },
    onError: (err: Error) =>
      notifications.show({ color: "danger", title: "Could not add account", message: err.message }),
  });

  const submit = () => mut.mutate();

  return { form, pending: mut.isPending, submit, type, name };
}
