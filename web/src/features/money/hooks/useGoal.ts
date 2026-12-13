import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../api";
import { goalLabel } from "../../../components/money/formatMoney";
import type { DialogProps } from "../types/money";
import { useMoneyFeedback } from "./useMoneyFeedback";

export function useGoal({ data, hidden, onClose }: DialogProps) {
  const { invalidate, errText } = useMoneyFeedback(data.currency, hidden);
  const [goalName, setGoalName] = useState("");
  const [goalTarget, setGoalTarget] = useState<number | string>("");
  const [goalOpening, setGoalOpening] = useState<number | string>(0);
  const [goalLinkedAcc, setGoalLinkedAcc] = useState<string | null>(null);
  const saveGoalMut = useMutation({
    mutationFn: () =>
      api.moneySaveGoal({
        name: goalName,
        target: Number(goalTarget),
        opening_saved: Number(goalOpening || 0),
        ...(goalLinkedAcc ? { linked_account_id: goalLinkedAcc } : {}),
      }),
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "success", message: `Created goal "${goalLabel(res.goal, hidden)}".` });

      onClose();
    },
    onError: (e: Error) => notifications.show({ color: "danger", title: "Failed", message: errText(e) }),
  });
  function close() {
    if (!saveGoalMut.isPending) onClose();
  }
  return {
    goalName,
    setGoalName,
    goalTarget,
    setGoalTarget,
    goalOpening,
    setGoalOpening,
    goalLinkedAcc,
    setGoalLinkedAcc,
    saveGoalMut,
    close,
  };
}
