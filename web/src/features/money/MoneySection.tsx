import { Group, Paper, Title } from "@mantine/core";
import type { ReactNode } from "react";
import { SectionAddButton } from "../../design-system/composites/layout/SectionAddButton";

export function MoneySection({
  title,
  label,
  onAdd,
  children,
}: {
  title: string;
  label: string;
  onAdd: () => void;
  children: ReactNode;
}) {
  return (
    <Paper component="section" withBorder p="md" radius="md">
      <Group justify="space-between" wrap="nowrap" gap="xs" mb={{ base: "xs", sm: "sm" }}>
        <Title order={2} size="h4">
          {title}
        </Title>
        <SectionAddButton label={label} onClick={onAdd} />
      </Group>
      {children}
    </Paper>
  );
}
