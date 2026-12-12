import { Button, Popover, Text } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { IconLock } from "@tabler/icons-react";

export function Privacy() {
  const [opened, { toggle, close }] = useDisclosure();
  return (
    <Popover opened={opened} onChange={close} trapFocus returnFocus width="min(18rem, 90vw)" shadow="md" radius="md">
      <Popover.Target>
        <Button variant="subtle" leftSection={<IconLock size={16} aria-hidden="true" />} onClick={toggle}>
          Privacy
        </Button>
      </Popover.Target>
      <Popover.Dropdown bg="var(--wb-surface)" bd={0}>
        <Text size="sm">This draft stays in this tab. No messages are sent.</Text>
        <Button data-autofocus mt="xs" variant="outline" onClick={close}>
          Got it
        </Button>
      </Popover.Dropdown>
    </Popover>
  );
}
