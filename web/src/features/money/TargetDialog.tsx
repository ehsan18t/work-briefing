import { NumberInput, Stack } from "@mantine/core";
import { MoneyActions } from "../../components/money/MoneyActions";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { useTarget } from "./hooks/useTarget";
import type { DialogProps } from "./types/money";

export function TargetDialog(props: DialogProps) {
  const { data: d } = props;
  const cur = d.currency;

  const { monthTargetVal, setMonthTargetVal, setMonthlyTargetMut, close } = useTarget(props);
  return (
    <ResponsiveDialog
      opened
      onClose={close}
      closeButtonProps={{ disabled: setMonthlyTargetMut.isPending }}
      title={`Savings target for ${d.month}`}
      size="sm"
    >
      <Stack gap="sm">
        <NumberInput
          label={`Target to save in ${d.month} (${cur})`}
          description="Overrides your default monthly savings target for this month only (e.g. 5,000 instead of 10,000)"
          min={0}
          placeholder="Enter amount"
          value={monthTargetVal}
          onChange={setMonthTargetVal}
        />
        <MoneyActions
          onClose={close}
          pending={setMonthlyTargetMut.isPending}
          submit={() => setMonthlyTargetMut.mutate()}
          disabled={monthTargetVal === "" || !Number.isFinite(Number(monthTargetVal)) || Number(monthTargetVal) < 0}
          label="Save target"
        />
      </Stack>
    </ResponsiveDialog>
  );
}
