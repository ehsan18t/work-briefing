import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../api";
import type { MoneyView } from "../types/money";
import { useMoneyFeedback } from "./useMoneyFeedback";

export function useOverview({ data, hidden }: MoneyView) {
  const { invalidate, errText } = useMoneyFeedback(data.currency, hidden);
  const [showBreakdown, setShowBreakdown] = useState(false);
  const rolloverMut = useMutation({
    mutationFn: () => api.moneyRolloverPlanned({ to_month: data.month }),
    onSuccess: (res) => {
      invalidate();
      notifications.show({
        color: "success",
        message: `Rolled ${res.moved.length} planned item(s) into ${res.to_month}.`,
      });
    },
    onError: (e: Error) => notifications.show({ color: "danger", title: "Rollover failed", message: errText(e) }),
  });
  return { rolloverMut, showBreakdown, setShowBreakdown };
}
