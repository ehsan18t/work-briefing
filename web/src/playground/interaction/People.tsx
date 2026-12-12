import { Avatar, Badge, Button, Drawer, Group, Stack, Text, Tooltip } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";

export function People() {
  const [opened, { open, close }] = useDisclosure();
  return (
    <>
      <Tooltip label="Example contributors" events={{ hover: true, focus: true, touch: false }}>
        <Button variant="outline" onClick={open}>
          People
        </Button>
      </Tooltip>
      <Drawer
        opened={opened}
        onClose={close}
        title="Example contributors"
        closeButtonProps={{ "aria-label": "Close contributors" }}
      >
        <Stack>
          <Group>
            <Avatar aria-hidden="true">AR</Avatar>
            <Text>Ari Reed</Text>
            <Badge variant="outline">Editor</Badge>
          </Group>
          <Text size="sm">No contributors will be contacted.</Text>
        </Stack>
      </Drawer>
    </>
  );
}
