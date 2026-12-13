import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../../api";
import { fmtMoney, maskMoneyText, planLabel } from "../formatMoney";
import { categoryOptions } from "../moneyOptions";
import { paymentAmount } from "../paymentAmount";
import type { SavePlannedFields, SavePlannedModalProps } from "../types/MoneyForms";
import { useInvalidateMoney } from "./useInvalidateMoney";

export function useSavePlanned({ onClose, categories, currency, defaultMonth, hidden }: SavePlannedModalProps) {
  const form = useForm<Omit<SavePlannedFields, "targetMonth"> & { targetMonth: string | null }>({
    initialValues: {
      title: "",
      amount: "",
      category: "Other",
      targetMonth: null,
      dueDate: "",
      emiMonths: 1,
      createTask: false,
      notes: "",
    },
  });
  const { title, category, targetMonth, dueDate, emiMonths, createTask, notes } = form.values;
  const amount = paymentAmount(form.values.amount);
  const invalidAmount = form.values.amount !== "" && amount === null;
  // Null follows the suggestion; clearing the field explicitly allows an undated plan.
  const monthValue = targetMonth ?? (dueDate.slice(0, 7) || defaultMonth);
  const monthToSave = (targetMonth ?? (dueDate ? "" : defaultMonth)).trim();

  const invalidate = useInvalidateMoney();

  const catOptions = categoryOptions(categories);
  const mut = useMutation({
    mutationFn: () =>
      api.moneySavePlanned({
        title,
        amount,
        category: category || "Other",
        ...(monthToSave ? { target_month: monthToSave } : {}),
        ...(dueDate ? { due_date: dueDate } : {}),
        ...(Number(emiMonths) > 1 ? { emi_months: Number(emiMonths) } : {}),
        create_task: createTask,
        notes,
      }),
    onSuccess: (res) => {
      invalidate();
      const label = hidden ? planLabel(res.planned, hidden) : title;
      notifications.show({
        color: "success",
        message: res.emi_created
          ? `Planned ${res.emi_created.length} monthly installments for "${label}".`
          : `Planned "${label}" (${fmtMoney(res.planned.estimated_minor, currency, hidden)}).`,
      });
      form.setValues({
        title: "",
        amount: "",
        targetMonth: null,
        dueDate: "",
        emiMonths: 1,
        createTask: false,
        notes: "",
      });
      onClose();
    },
    onError: (err: Error) =>
      notifications.show({
        color: "danger",
        title: "Could not plan expense",
        message: maskMoneyText(err.message, currency, hidden),
      }),
  });

  const canSubmit = !!title.trim() && amount !== null;
  const submit = () => {
    if (canSubmit && !mut.isPending) mut.mutate();
  };

  return { form, canSubmit, invalidAmount, catOptions, monthValue, pending: mut.isPending, submit };
}
