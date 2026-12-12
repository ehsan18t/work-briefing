import { ActionIcon, HoverCard, Text } from "@mantine/core";
import { IconInfoCircle } from "@tabler/icons-react";

export function HelpHint({ label, text }: { label: string; text: string }) {
  return (
    <HoverCard
      role="tooltip"
      events={{ hover: true, focus: true, touch: true }}
      width="min(18rem, 90vw)"
      shadow="md"
      radius="md"
      position="top"
      withArrow
    >
      <HoverCard.Target>
        <ActionIcon variant="subtle" color="neutral" aria-label={`About ${label}`} my="-0.375rem">
          <IconInfoCircle size={16} stroke={1.8} aria-hidden />
        </ActionIcon>
      </HoverCard.Target>
      <HoverCard.Dropdown bg="var(--wb-surface)" bd={0}>
        <Text size="sm">{text}</Text>
      </HoverCard.Dropdown>
    </HoverCard>
  );
}
