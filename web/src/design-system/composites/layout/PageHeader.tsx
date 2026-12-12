import { Text, Title } from "@mantine/core";
import type { ReactNode } from "react";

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
    <header className="tw:mb-4 tw:flex tw:flex-wrap tw:items-center tw:justify-between tw:gap-2">
      <div>
        <Title order={2} className="tw:text-heading tw:font-heading tw:tracking-heading">
          {title}
        </Title>
        <Text size="sm" className="tw:mt-1 tw:text-muted">
          {description}
        </Text>
      </div>
      {actions && <div className="tw:flex tw:min-w-0 tw:flex-wrap tw:items-center tw:gap-2">{actions}</div>}
    </header>
  );
}
