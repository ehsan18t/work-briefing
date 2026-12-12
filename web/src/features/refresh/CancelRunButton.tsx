import { Button } from "@mantine/core";
import { IconPlayerStop } from "@tabler/icons-react";
import { useCancelRun } from "./hooks/useCancelRun";
export function CancelRunButton({ id }: { id: string }) {
  const cancel = useCancelRun(id);
  return (
    <Button
      size="compact-xs"
      variant="subtle"
      color="danger"
      leftSection={<IconPlayerStop size={13} stroke={1.9} />}
      loading={cancel.isPending}
      onClick={() => cancel.mutate()}
    >
      Cancel
    </Button>
  );
}
