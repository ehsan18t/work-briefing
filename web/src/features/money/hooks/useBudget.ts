import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../api";
import type { MoneyView } from "../types/money";
import { useMoneyFeedback } from "./useMoneyFeedback";

export function useBudget({ data, hidden }: MoneyView) {
  const { invalidate, errText } = useMoneyFeedback(data.currency, hidden);
  const [budgetCat, setBudgetCat] = useState<string | null>("Food & Dining");
  const [budgetLimit, setBudgetLimit] = useState<number | string>("");
  const setBudgetMut = useMutation({
    mutationFn: () => {
      const targetCat = budgetCat || "Other";
      const existingBudget = data.budgets.find((b) => b.category.toLowerCase() === targetCat.toLowerCase());
      return api.moneySetBudget({
        category: targetCat,
        limit: Number(budgetLimit || 0),
        month: existingBudget?.month ?? "*",
      });
    },
    onSuccess: () => {
      invalidate();
      notifications.show({ color: "success", message: `Saved budget for ${budgetCat}.` });
      setBudgetLimit("");
    },
    onError: (e: Error) => notifications.show({ color: "danger", title: "Failed", message: errText(e) }),
  });
  return { budgetCat, setBudgetCat, budgetLimit, setBudgetLimit, setBudgetMut };
}
