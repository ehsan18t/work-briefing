import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../api";
import type { DialogProps } from "../types/money";
import { useMoneyFeedback } from "./useMoneyFeedback";

export function useTarget({ data, hidden, onClose }: DialogProps) {
  const { invalidate, errText } = useMoneyFeedback(data.currency, hidden);
  const [monthTargetVal, setMonthTargetVal] = useState<number | string>(
    hidden ? "" : Math.round(data.guardrails.monthly_savings_target_minor / 100),
  );
  const setMonthlyTargetMut = useMutation({
    mutationFn: () => api.moneySetMonthlyTarget({ target: Number(monthTargetVal || 0), month: data.month }),
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "success", message: `Set ${res.month} savings target.` });
      onClose();
    },
    onError: (e: Error) => notifications.show({ color: "danger", title: "Failed", message: errText(e) }),
  });
  function close() {
    if (!setMonthlyTargetMut.isPending) onClose();
  }
  return { monthTargetVal, setMonthTargetVal, setMonthlyTargetMut, close };
}
