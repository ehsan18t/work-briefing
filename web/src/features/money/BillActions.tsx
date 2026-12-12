import { ActionIcon, Group, Menu, Tooltip, useMatches } from "@mantine/core";
import { IconDots, IconPlayerPause, IconPlayerPlay, IconTrash } from "@tabler/icons-react";

export function BillActions({
  name,
  paused,
  toggling,
  deleting,
  onToggle,
  onDelete,
}: {
  name: string;
  paused: boolean;
  toggling: boolean;
  deleting: boolean;
  onToggle: () => void;
  onDelete: () => void;
}) {
  const compact = useMatches({ base: true, sm: false });
  const label = paused ? "Resume bill" : "Pause bill";
  const ToggleIcon = paused ? IconPlayerPlay : IconPlayerPause;
  const toggle = <ToggleIcon size={16} aria-hidden />;
  const trash = <IconTrash size={16} aria-hidden />;
  if (compact) {
    return (
      <Menu position="bottom-end">
        <Menu.Target>
          <ActionIcon variant="subtle" aria-label={`More actions for ${name}`} loading={toggling || deleting} ml="auto">
            <IconDots size={18} aria-hidden />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Item leftSection={toggle} onClick={onToggle}>
            {label}
          </Menu.Item>
          <Menu.Item color="danger" leftSection={trash} onClick={onDelete}>
            Delete bill
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
    );
  }
  return (
    <Group gap={4} wrap="nowrap">
      <Tooltip label={label}>
        <ActionIcon variant="subtle" loading={toggling} onClick={onToggle} aria-label={label}>
          {toggle}
        </ActionIcon>
      </Tooltip>
      <Tooltip label="Delete bill">
        <ActionIcon variant="subtle" color="danger" loading={deleting} onClick={onDelete} aria-label="Delete bill">
          {trash}
        </ActionIcon>
      </Tooltip>
    </Group>
  );
}
