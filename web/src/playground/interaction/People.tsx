import { Avatar, Badge, Button, Drawer, Group, Stack, Text, Tooltip } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { IconUsers } from "@tabler/icons-react";

export function People() {
  const [opened, { open, close }] = useDisclosure();
  return (
    <>
      <Tooltip label="Example contributors" events={{ hover: true, focus: true, touch: false }}>
        <Button variant="outline" onClick={open} leftSection={<IconUsers size={18} aria-hidden="true" />}>
          People
        </Button>
      </Tooltip>
      <Drawer
        opened={opened}
        onClose={close}
        title="Example contributors"
        classNames={{ content: "tw:bg-surface", header: "tw:bg-surface" }}
        closeButtonProps={{ "aria-label": "Close contributors", iconSize: 22 }}
      >
        <Stack>
          <Group>
            <Avatar aria-hidden="true">AR</Avatar>
            <Text>Ari Reed</Text>
            <Badge variant="light">Editor</Badge>
          </Group>
          <Text size="sm">No contributors will be contacted.</Text>
        </Stack>
      </Drawer>
    </>
  );
}
