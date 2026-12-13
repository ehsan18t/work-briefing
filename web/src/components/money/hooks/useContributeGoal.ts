import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../../api";
import { goalLabel, maskMoneyText } from "../formatMoney";
import { paymentAmount } from "../paymentAmount";
import type { ContributeGoalFields, ContributeGoalModalProps } from "../types/MoneyForms";
import { useInvalidateMoney } from "./useInvalidateMoney";
import { useMoneyIntent } from "./useMoneyIntent";

export function useContributeGoal({ goal, onClose, accounts, currency, hidden }: ContributeGoalModalProps) {
  const savingsOptions = accounts
    .filter((a) => !a.archived && ["savings", "dps_fdr"].includes(a.type))
    .map((a) => ({ value: a.id, label: a.name }));
  const linkedId = savingsOptions.find((option) => option.value === goal?.linked_account_id)?.value;

  // A goal-keyed draft keeps its initial destination during retries.
  const form = useForm<ContributeGoalFields>({
    initialValues: { kind: "earmark", amount: "", account: null, toAccount: linkedId ?? null, note: "" },
  });
  const { kind, account, toAccount, note } = form.values;
  const amount = paymentAmount(form.values.amount);
  const invalidAmount = form.values.amount !== "" && amount === null;

  const invalidate = useInvalidateMoney();
  const intent = useMoneyIntent();

  const liquidOptions = accounts
    .filter((a) => !a.archived && ["bank", "mfs", "cash"].includes(a.type))
    .map((a) => ({ value: a.id, label: `${a.name} (${a.type})` }));

  const mut = useMutation({
    mutationFn: () => {
      if (!goal) throw new Error("No goal selected");
      return api.moneyContributeGoal(
        goal.id,
        intent.withKey(goal.id, {
          amount,
          kind,
          ...(account ? { account } : {}),
          ...(kind === "transfer" && toAccount ? { to_account: toAccount } : {}),
          note,
        }),
      );
    },
    onSuccess: () => {
      invalidate();
      notifications.show({
        color: "success",
        message: `Saved ${hidden ? "••••" : `${amount} ${currency}`} toward "${goalLabel(goal, hidden)}".`,
      });
      intent.reset();
      onClose();
    },
    onError: (err: Error) => {
      // A later refusal (e.g. the account was archived) cannot settle an earlier lost response.
      if (!intent.uncertain) intent.failed(err);
      notifications.show({
        color: "danger",
        title: "Contribution not confirmed",
        message: maskMoneyText(err.message, currency, hidden),
      });
    },
  });
  const locked = mut.isPending || intent.uncertain;
  const close = () => {
    if (mut.isPending) return;
    if (intent.uncertain) invalidate();
    intent.reset();
    onClose();
  };

  // Recheck refreshed choices without rewriting the draft or its retry key.
  const staleSource = !!account && !liquidOptions.some((option) => option.value === account);
  const staleDestination = !!toAccount && !savingsOptions.some((option) => option.value === toAccount);
  const canSubmit =
    intent.uncertain ||
    (amount !== null && !staleSource && (kind === "earmark" || (!!account && !!toAccount && !staleDestination)));

  const submit = () => {
    if (canSubmit && !mut.isPending) mut.mutate();
  };

  return {
    form,
    kind,
    canSubmit,
    invalidAmount,
    staleSource,
    staleDestination,
    uncertain: intent.uncertain,
    liquidOptions,
    savingsOptions,
    pending: mut.isPending,
    locked,
    close,
    submit,
  };
}
