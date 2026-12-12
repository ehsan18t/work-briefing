import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../../api";
import type { SettlementProps } from "../types/money";
import { useMoneyFeedback } from "./useMoneyFeedback";

export function useForgive({ data, hidden, onClose, item }: SettlementProps) {
  const { invalidate, errText } = useMoneyFeedback(data.currency, hidden);

  const forgiveIouMut = useMutation({
    mutationFn: () => api.moneyForgiveIou(item.id),
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "neutral", message: `Forgave remaining IOU with ${res.iou.person}.` });
      onClose();
    },
    onError: (e: Error) => notifications.show({ color: "danger", title: "Failed", message: errText(e) }),
  });
  function close() {
    if (!forgiveIouMut.isPending) onClose();
  }
  return { forgiveIouMut, close };
}
