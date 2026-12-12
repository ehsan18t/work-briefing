import { Text } from "@mantine/core";

export function SummaryList({ items }: { items: { label: string; value: string }[] }) {
  return (
    <dl className="tw:m-0 tw:flex tw:flex-col tw:gap-1 tw:sm:flex-row tw:sm:flex-wrap tw:sm:gap-6">
      {items.map(({ label, value }) => (
        <div key={label} className="tw:flex tw:items-baseline tw:justify-between tw:gap-3 tw:sm:flex-col tw:sm:gap-0">
          <Text component="dt" size="sm" c="dimmed">
            {label}
          </Text>
          <Text component="dd" size="sm" fw={600} m={0} className="tw:tabular-nums tw:text-right">
            {value}
          </Text>
        </div>
      ))}
    </dl>
  );
}
