import { ActionIcon, Anchor, Badge, Group, Stack, Text, Tooltip } from "@mantine/core";
import { IconExternalLink } from "@tabler/icons-react";
import { CompletionCheckbox } from "../design-system/primitives/CompletionCheckbox";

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
    <li className="wb-row" data-closed={checked ? "true" : undefined}>
      <div className="wb-row-layout">
        <CompletionCheckbox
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
                c="var(--wb-text)"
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
              <Badge size="xs" variant="light" color="neutral">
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
          <Group gap={2} wrap="nowrap">
            <Tooltip label="Open source">
              <ActionIcon
                className="tw:text-muted tw:hover:text-accent"
                variant="subtle"
                color="neutral"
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
    </li>
  );
}
