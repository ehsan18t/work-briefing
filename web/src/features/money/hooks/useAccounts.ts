import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import type { MoneyAccountView } from "../../../../../shared/types";
import { api } from "../../../api";
import type { MoneyView } from "../types/money";
import { useMoneyConfirm } from "./useMoneyConfirm";
import { useMoneyFeedback } from "./useMoneyFeedback";

export function useAccounts({ data, hidden }: MoneyView) {
  const { confirm, confirmation } = useMoneyConfirm(data.currency, hidden);
  const { invalidate, errText } = useMoneyFeedback(data.currency, hidden);
  const archiveAccMut = useMutation({
    mutationFn: (id: string) => api.moneyArchiveAccount(id),
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "neutral", message: `Archived account "${res.account.name}".` });
    },
    onError: (e: Error) => notifications.show({ color: "danger", title: "Failed", message: errText(e) }),
  });
  function archiveAccount(a: MoneyAccountView) {
    confirm("Archive account?", "Archive account", `“${a.name}” will no longer appear in your active accounts.`, () =>
      archiveAccMut.mutate(a.id),
    );
  }
  return { confirmation, archiveAccMut, archiveAccount };
}
