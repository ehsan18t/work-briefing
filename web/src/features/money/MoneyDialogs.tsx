import {
  AffordabilityModal,
  ContributeGoalModal,
  LogTransactionModal,
  PayBillModal,
  ReconcileAccountModal,
  RecordIouModal,
  SaveAccountModal,
  SaveBillModal,
  SavePlannedModal,
} from "../../components/money/MoneyModals";
import { accountOptions } from "../../components/money/moneyOptions";
import { ForgiveDialog } from "./ForgiveDialog";
import { GoalDialog } from "./GoalDialog";
import { shiftMonth } from "./hooks/useMoneyPage";
import { PlannedPaymentDialog } from "./PlannedPaymentDialog";
import { SettlementDialog } from "./SettlementDialog";
import { TargetDialog } from "./TargetDialog";
import type { ModalState, MoneyView } from "./types/money";
export function MoneyDialogs({ data: d, hidden, active, close, closeAndCheck }: MoneyView & ModalState) {
  const contribGoal = active?.kind === "contribute" ? active.item : null;
  const reconcileAcc = active?.kind === "reconcile" ? active.item : null;
  const payBillItem = active?.kind === "payBill" ? active.item : null;
  const cur = d.currency;
  const accSelectData = accountOptions(d.accounts);
  const view = { data: d, hidden };
  return (
    <>
      {active?.kind === "log" && (
        <LogTransactionModal
          onClose={closeAndCheck}
          accounts={d.accounts}
          categories={d.categories}
          currency={cur}
          hidden={hidden}
        />
      )}
      <AffordabilityModal
        opened={active?.kind === "afford"}
        onClose={close}
        currency={cur}
        hidden={hidden}
        month={d.month}
      />
      <SaveBillModal
        opened={active?.kind === "bill"}
        onClose={close}
        accounts={d.accounts}
        categories={d.categories}
        currency={cur}
      />
      <SavePlannedModal
        opened={active?.kind === "plan"}
        onClose={close}
        categories={d.categories}
        currency={cur}
        defaultMonth={shiftMonth(d.month, 1)}
        hidden={hidden}
      />
      <RecordIouModal opened={active?.kind === "iou"} onClose={close} accounts={d.accounts} currency={cur} />
      <SaveAccountModal opened={active?.kind === "account"} onClose={close} currency={cur} />
      <ContributeGoalModal
        key={contribGoal?.id ?? "closed"}
        goal={contribGoal}
        onClose={close}
        accounts={d.accounts}
        currency={cur}
        hidden={hidden}
      />

      {reconcileAcc && (
        <ReconcileAccountModal
          key={reconcileAcc.id}
          account={reconcileAcc}
          onClose={closeAndCheck}
          currency={cur}
          hidden={hidden}
        />
      )}

      {payBillItem && (
        <PayBillModal
          key={payBillItem.id}
          bill={payBillItem}
          onClose={close}
          accountOptions={accSelectData}
          currency={cur}
          hidden={hidden}
        />
      )}
      {active?.kind === "payPlan" && <PlannedPaymentDialog {...view} item={active.item} onClose={close} />}
      {active?.kind === "settle" && <SettlementDialog {...view} item={active.item} onClose={close} />}
      {active?.kind === "forgive" && <ForgiveDialog {...view} item={active.item} onClose={close} />}
      {active?.kind === "goal" && <GoalDialog {...view} onClose={close} />}
      {active?.kind === "target" && <TargetDialog {...view} onClose={close} />}
    </>
  );
}
