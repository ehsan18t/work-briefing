import { useState } from "react";
import { maskMoneyText } from "../../../components/money/formatMoney";
import type { ConfirmDialogProps } from "../../../design-system/composites/dialogs/types/Dialog";

export function useMoneyConfirm(currency: string, hidden: boolean) {
  const [request, ask] = useState<Omit<ConfirmDialogProps, "opened" | "onClose"> | null>(null);
  function close() {
    ask(null);
  }
  function confirm(title: string, confirmLabel: string, description: string, action: () => void) {
    ask({
      title,
      confirmLabel,
      children: maskMoneyText(description, currency, hidden),
      onConfirm: () => {
        close();
        action();
      },
    });
  }
  return { confirm, confirmation: request && { ...request, opened: true, onClose: close } };
}
