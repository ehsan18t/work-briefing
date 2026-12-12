import { Button, Drawer, Group, Stack, Text } from "@mantine/core";
import { IconAdjustmentsHorizontal } from "@tabler/icons-react";
import { sheetStyles } from "../dialogs/dialogStyles";
import { useListFilters } from "./hooks/useListFilters";
import type { ListFiltersProps } from "./types/ListFilters";

export function ListFilters({ title, summary, active, onReset, focusSearch, children }: ListFiltersProps) {
  const { compact, opened, open, close } = useListFilters(focusSearch);
  if (!compact) return children;
  return (
    <>
      <Group justify="space-between" gap="xs">
        <Text size="sm" c="dimmed" role="status">
          {summary}
        </Text>
        <Button
          variant={active ? "light" : "default"}
          leftSection={<IconAdjustmentsHorizontal size={17} aria-hidden />}
          aria-haspopup="dialog"
          aria-expanded={opened}
          onClick={open}
        >
          Filters{active ? ` (${active})` : ""}
        </Button>
      </Group>
      <Drawer
        opened={opened}
        onClose={close}
        title={title}
        position="bottom"
        classNames={sheetStyles}
        closeButtonProps={{ "aria-label": "Close filters" }}
      >
        <Stack>
          {children}
          <Group grow>
            <Button variant="default" disabled={!active} onClick={onReset}>
              Reset
            </Button>
            <Button onClick={close}>Show results</Button>
          </Group>
        </Stack>
      </Drawer>
    </>
  );
}
