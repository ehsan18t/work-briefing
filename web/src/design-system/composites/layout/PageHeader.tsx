import { Text, Title } from "@mantine/core";
import type { ReactNode } from "react";
import styles from "./Layout.module.css";

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description: string;
  actions: ReactNode;
}) {
  return (
    <header className={styles.header}>
      <div>
        <Title order={2} className={styles.heading}>
          {title}
        </Title>
        <Text mt={4} size="sm" c="dimmed">
          {description}
        </Text>
      </div>
      {actions && <div className={styles.actions}>{actions}</div>}
    </header>
  );
}
