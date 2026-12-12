import { Button } from "@mantine/core";
import { IconPigMoney } from "@tabler/icons-react";
import type { MoneySavingsGoalView } from "../../../../shared/types";
import type { OpenDialog } from "./types/money";

export function ContributeButton({ goal, open }: { goal: MoneySavingsGoalView; open: OpenDialog }) {
  return (
    <Button
      variant="subtle"
      w="fit-content"
      leftSection={<IconPigMoney size={17} aria-hidden />}
      onClick={() => open({ kind: "contribute", item: goal })}
    >
      Contribute
    </Button>
  );
}
