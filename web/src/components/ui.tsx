import { ActionIcon, Anchor, Badge, Checkbox, Group, Paper, Stack, Text, Title, Tooltip } from "@mantine/core";
import { IconExternalLink, IconInbox } from "@tabler/icons-react";
import type { ReactNode } from "react";

export function PageHeader({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <header className="wb-page-heading">
      <div>
        <Title order={1} className="wb-page-title">
          {title}
        </Title>
        {description && (
          <Text className="wb-page-description" c="dimmed">
            {description}
          </Text>
        )}
      </div>
      {action}
    </header>
  );
}

export function SectionHeader({
  title,
  count,
  badgeColor = "gray",
  subtitle,
  icon,
}: {
  title: string;
  count?: number;
  badgeColor?: string;
  subtitle?: string;
  icon?: ReactNode;
}) {
  return (
    <div className="wb-section-heading">
      {icon && (
        <span className="wb-section-icon" data-tone={badgeColor}>
          {icon}
        </span>
      )}
      <div>
        <Group gap={8}>
          <Title order={3}>{title}</Title>
          {typeof count === "number" && <span className="wb-count wb-tabular">{count}</span>}
        </Group>
        {subtitle && (
          <Text size="xs" c="dimmed" mt={2}>
            {subtitle}
          </Text>
        )}
      </div>
    </div>
  );
}

export function EmptyState({ message, icon, action }: { message: string; icon?: ReactNode; action?: ReactNode }) {
  return (
    <div className="wb-empty">
      <span className="wb-empty-icon">{icon ?? <IconInbox size={23} stroke={1.7} />}</span>
      <Text c="dimmed" size="sm">
        {message}
      </Text>
      {action}
    </div>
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
    <div className="wb-row" data-closed={checked ? "true" : undefined}>
      <div className="wb-row-layout">
        <Checkbox
          className="wb-row-check"
          aria-label={checked ? `Reopen ${id}` : `Mark ${id} completed`}
          checked={checked}
          disabled={disabled}
          onChange={onToggle}
        />
        <Stack gap={5} className="wb-row-content">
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
        {link && (
          <Group gap={2} wrap="nowrap" className="wb-row-actions">
            <Tooltip label="Open source">
              <ActionIcon
                size={36}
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
      </div>
    </div>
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
