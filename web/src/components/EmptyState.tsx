import { Text } from "@mantine/core";
import type { ReactNode } from "react";

export function EmptyState({ message, action }: { message: string; action?: ReactNode }) {
  return (
    <div className="wb-empty">
      <Text c="dimmed" size="sm">
        {message}
      </Text>
      {action}
    </div>
  );
}
