import { Button, Group, Text } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import type { GoogleOptions } from "./types/form";

export function PickerButton({ state, label }: { state: GoogleOptions; label: string }) {
  return (
    <Group gap="xs">
      <Button variant="light" leftSection={<IconSearch aria-hidden />} loading={state.isFetching} onClick={state.load}>
        {label}
      </Button>
      {state.error && (
        <Text size="xs" c="danger">
          {state.error.message}
        </Text>
      )}
      {state.data && (
        <Text size="xs" c="dimmed">
          {state.data.options.length} found
        </Text>
      )}
    </Group>
  );
}
