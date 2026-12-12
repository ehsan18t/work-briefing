import { Group, Text, Title } from "@mantine/core";

export function SectionHeader({ title, count, subtitle }: { title: string; count?: number; subtitle?: string }) {
  return (
    <div className="wb-section-heading">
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
