import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "../../../api";
import { fmtMoney, maskMoneyText } from "../formatMoney";
import { categoryOptions } from "../moneyOptions";
import type { SavePlannedFields, SavePlannedModalProps } from "../types/MoneyForms";
import { useInvalidateMoney } from "./useInvalidateMoney";

export function useSavePlanned({ opened, onClose, categories, currency, defaultMonth, hidden }: SavePlannedModalProps) {
  const form = useForm<SavePlannedFields>({
    initialValues: {
      title: "",
      amount: "",
      category: "Other",
      targetMonth: defaultMonth,
      dueDate: "",
      emiMonths: 1,
      createTask: false,
      notes: "",
    },
  });
  const { title, amount, category, targetMonth, dueDate, emiMonths, createTask, notes } = form.values;

  const invalidate = useInvalidateMoney();

  const { setFieldValue } = form;
  useEffect(() => {
    if (opened) setFieldValue("targetMonth", defaultMonth);
  }, [opened, defaultMonth, setFieldValue]);

  const catOptions = categoryOptions(categories);
  const mut = useMutation({
    mutationFn: () =>
      api.moneySavePlanned({
        title,
        amount: Number(amount),
        category: category || "Other",
        ...(targetMonth.trim() ? { target_month: targetMonth.trim() } : {}),
        ...(dueDate ? { due_date: dueDate } : {}),
        ...(Number(emiMonths) > 1 ? { emi_months: Number(emiMonths) } : {}),
        create_task: createTask,
        notes,
      }),
    onSuccess: (res) => {
      invalidate();
      notifications.show({
        color: "success",
        message: res.emi_created
          ? `Planned ${res.emi_created.length} monthly installments for "${title}".`
          : `Planned "${title}" (${fmtMoney(res.planned.estimated_minor, currency, hidden)}).`,
      });
      form.setValues({ title: "", amount: "", dueDate: "", emiMonths: 1, createTask: false, notes: "" });
      onClose();
    },
    onError: (err: Error) =>
      notifications.show({
        color: "danger",
        title: "Could not plan expense",
        message: maskMoneyText(err.message, currency, hidden),
      }),
  });

  const submit = () => mut.mutate();

  return { form, amount, catOptions, pending: mut.isPending, submit, title };
}
