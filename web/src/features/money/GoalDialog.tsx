import { NumberInput, Select, Stack, TextInput } from "@mantine/core";
import { MoneyActions } from "../../components/money/MoneyActions";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { useGoal } from "./hooks/useGoal";
import type { DialogProps } from "./types/money";

export function GoalDialog(props: DialogProps) {
  const { data: d } = props;
  const cur = d.currency;
  const activeAccounts = d.accounts.filter((a) => !a.archived);
  const savingsAccSelectData = activeAccounts
    .filter((a) => a.type === "savings" || a.type === "dps_fdr")
    .map((a) => ({ value: a.id, label: a.name }));
  const {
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
  } = useGoal(props);
  return (
    <ResponsiveDialog
      opened
      onClose={close}
      closeButtonProps={{ disabled: saveGoalMut.isPending }}
      title="Create savings goal"
      size="sm"
    >
      <Stack gap="sm">
        <TextInput label="Goal name" value={goalName} onChange={(e) => setGoalName(e.currentTarget.value)} required />
        <NumberInput label={`Target amount (${cur})`} min={1} value={goalTarget} onChange={setGoalTarget} required />
        <NumberInput
          label={`Already saved before today (${cur})`}
          min={0}
          value={goalOpening}
          onChange={setGoalOpening}
        />
        {savingsAccSelectData.length > 0 && (
          <Select
            label="Linked savings/DPS account (optional)"
            clearable
            data={savingsAccSelectData}
            value={goalLinkedAcc}
            onChange={setGoalLinkedAcc}
          />
        )}
        <MoneyActions
          onClose={close}
          pending={saveGoalMut.isPending}
          submit={() => saveGoalMut.mutate()}
          disabled={!goalName.trim() || !(Number(goalTarget) > 0)}
          label="Create goal"
        />
      </Stack>
    </ResponsiveDialog>
  );
}
