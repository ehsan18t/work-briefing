import { Group, Stack, Title } from "@mantine/core";
import type { ReactNode } from "react";
import { HelpHint } from "../../design-system/primitives/HelpHint";
import styles from "./Settings.module.css";

export function Section({
  id,
  title,
  children,
  description,
  action,
}: {
  id?: string;
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className={styles.section}>
      <Stack gap="md">
        <Group gap="xs" justify="space-between">
          <Group gap={0} wrap="nowrap">
            <Title order={2} size="h3">
              {title}
            </Title>
            {description && <HelpHint label={title} text={description} />}
          </Group>
          {action}
        </Group>
        <Stack gap="sm">{children}</Stack>
      </Stack>
    </section>
  );
}
