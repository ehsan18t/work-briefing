import { ActionIcon, Anchor, Badge, Checkbox, Group, Paper, Stack, Text, Title, Tooltip } from "@mantine/core";
import { IconExternalLink, IconInbox } from "@tabler/icons-react";
import type { ReactNode } from "react";

export function SectionHeader({
  title,
  count,
  badgeColor = "gray",
  subtitle,
  right,
}: {
  title: string;
  count?: number;
  badgeColor?: string;
  subtitle?: string;
  right?: ReactNode;
}) {
  return (
    <Group justify="space-between" align="center" gap="xs" wrap="wrap">
      <Group gap="xs" align="center" wrap="wrap">
        <Title order={5} fw={600}>
          {title}
        </Title>
        {typeof count === "number" && (
          <Badge size="xs" variant="light" color={badgeColor} className="wb-tabular">
            {count}
          </Badge>
        )}
        {subtitle && (
          <Text size="xs" c="dimmed">
            {subtitle}
          </Text>
        )}
      </Group>
      {right}
    </Group>
  );
}

export function EmptyState({ message, icon }: { message: string; icon?: ReactNode }) {
  return (
    <Paper p="lg" radius="md" className="wb-empty">
      <Group gap="sm" justify="center">
        <Text c="dimmed" lh={0}>
          {icon ?? <IconInbox size={18} stroke={1.7} />}
        </Text>
        <Text c="dimmed" size="sm">
          {message}
        </Text>
      </Group>
    </Paper>
  );
}

export function NoteRow({
  id,
  title,
  link,
  checked = false,
  disabled = false,
  badge,
  meta,
  onToggle,
}: {
  id: string;
  title: string;
  link?: string | null;
  checked?: boolean;
  disabled?: boolean;
  badge?: string;
  meta?: string;
  onToggle: () => void;
}) {
  return (
    <Paper px="sm" py={10} radius="md" className="wb-row" data-closed={checked ? "true" : undefined}>
      <Group justify="space-between" wrap="nowrap" gap="sm" align="flex-start">
        <Group wrap="nowrap" gap="sm" align="flex-start" style={{ flex: 1, minWidth: 0 }}>
          <Checkbox
            mt={2}
            aria-label={checked ? `Reopen ${id}` : `Mark ${id} completed`}
            checked={checked}
            disabled={disabled}
            onChange={onToggle}
          />
          <Stack gap={3} style={{ flex: 1, minWidth: 0 }}>
            <Group gap={6} wrap="wrap" align="center">
              {link && !checked ? (
                <Anchor
                  href={link}
                  target="_blank"
                  rel="noreferrer"
                  size="sm"
                  fw={500}
                  c="var(--mantine-color-text)"
                  className="wb-row-title"
                >
                  {title}
                </Anchor>
              ) : (
                <Text
                  size="sm"
                  fw={checked ? 400 : 500}
                  {...(checked ? { td: "line-through", c: "dimmed" } : {})}
                  lh={1.4}
                >
                  {title}
                </Text>
              )}
              {badge && (
                <Badge size="xs" variant="light" color="gray">
                  {badge}
                </Badge>
              )}
            </Group>
            {meta && (
              <Text size="xs" c="dimmed" className="wb-tabular">
                {meta}
              </Text>
            )}
          </Stack>
        </Group>
        {link && (
          <Group gap={2} wrap="nowrap" className="wb-row-actions">
            <Tooltip label="Open source">
              <ActionIcon
                size="sm"
                variant="subtle"
                color="gray"
                component="a"
                href={link}
                target="_blank"
                rel="noreferrer"
                aria-label="Open source"
              >
                <IconExternalLink size={16} stroke={1.8} />
              </ActionIcon>
            </Tooltip>
          </Group>
        )}
      </Group>
    </Paper>
  );
}

export function StatTile({ label, value }: { label: string; value: string | number }) {
  return (
    <Paper px="md" py="sm" radius="md" className="wb-card" style={{ minWidth: 132 }}>
      <Stack gap={2}>
        <Text size="xs" c="dimmed" fw={500}>
          {label}
        </Text>
        <Text size="lg" fw={600} className="wb-tabular">
          {typeof value === "number" ? value.toLocaleString() : value}
        </Text>
      </Stack>
    </Paper>
  );
}
