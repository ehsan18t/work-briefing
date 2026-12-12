import { ActionIcon, Button, Tooltip, useMatches } from "@mantine/core";
import { IconPlus } from "@tabler/icons-react";

export function SectionAddButton({ label, onClick }: { label: string; onClick: () => void }) {
  const compact = useMatches({ base: true, sm: false });
  if (compact) {
    return (
      <Tooltip label={label}>
        <ActionIcon variant="subtle" aria-label={label} onClick={onClick}>
          <IconPlus size={20} aria-hidden />
        </ActionIcon>
      </Tooltip>
    );
  }
  return (
    <Button variant="light" leftSection={<IconPlus size={16} aria-hidden />} onClick={onClick}>
      {label}
    </Button>
  );
}
