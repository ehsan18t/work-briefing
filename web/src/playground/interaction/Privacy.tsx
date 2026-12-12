import { Button, Popover, Text } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";

export function Privacy() {
  const [opened, { toggle, close }] = useDisclosure();
  return (
    <Popover opened={opened} onChange={close} trapFocus returnFocus width="min(18rem, 90vw)">
      <Popover.Target>
        <Button variant="subtle" onClick={toggle}>
          Privacy
        </Button>
      </Popover.Target>
      <Popover.Dropdown>
        <Text size="sm">This draft stays in this tab. No messages are sent.</Text>
        <Button data-autofocus mt="xs" variant="outline" onClick={close}>
          Got it
        </Button>
      </Popover.Dropdown>
    </Popover>
  );
}
