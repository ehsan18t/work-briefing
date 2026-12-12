import { Button } from "@mantine/core";
import { IconCheck } from "@tabler/icons-react";

export function MarkPaidButton({ onClick }: { onClick: () => void }) {
  return (
    <Button variant="light" leftSection={<IconCheck aria-hidden />} onClick={onClick}>
      Mark paid
    </Button>
  );
}
