import { Text, Title } from "@mantine/core";
import type { ReactNode } from "react";

export function PageHeader({
  title,
  description,
  action,
  order = 1,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  order?: 1 | 2;
}) {
  return (
    <header className="tw:py-0.5 tw:flex tw:flex-wrap tw:items-center tw:justify-between tw:gap-2">
      <div>
        <Title order={order} className="tw:text-heading tw:font-semibold tw:tracking-tight">
          {title}
        </Title>
        {description && (
          <Text size="sm" className="tw:mt-1 tw:text-muted">
            {description}
          </Text>
        )}
      </div>
      {action}
    </header>
  );
}
