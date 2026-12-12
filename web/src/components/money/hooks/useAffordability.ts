import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { type ChangeEvent, useEffect, useState } from "react";
import { api } from "../../../api";
import { maskMoneyText } from "../formatMoney";
import type { AffordabilityModalProps } from "../types/MoneyForms";

export function useAffordability({ opened, currency, hidden, month }: AffordabilityModalProps) {
  const [amount, setAmount] = useState<number | string>("");
  const [title, setTitle] = useState("");

  const {
    data: result,
    reset,
    isPending: pending,
    mutate,
  } = useMutation({
    mutationFn: () => api.moneyAffordability({ amount: Number(amount), month, ...(title ? { title } : {}) }),
    onError: (err: Error) =>
      notifications.show({ color: "danger", title: "Error", message: maskMoneyText(err.message, currency, hidden) }),
  });

  useEffect(() => {
    if (opened) {
      setAmount("");
      setTitle("");
      reset();
    }
  }, [opened, reset]);

  const verdictColor =
    result?.verdict === "comfortable"
      ? "success"
      : result?.verdict === "tight" || result?.verdict === "cuts_savings"
        ? "warning"
        : "danger";

  const submit = () => mutate();

  const changeTitle = (event: ChangeEvent<HTMLInputElement>) => setTitle(event.currentTarget.value);

  return { amount, setAmount, changeTitle, result, pending, verdictColor, submit, title };
}
