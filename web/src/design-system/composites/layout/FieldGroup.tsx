import { SimpleGrid, type SimpleGridProps } from "@mantine/core";

export function FieldGroup(props: SimpleGridProps) {
  return (
    <SimpleGrid minColWidth="min(100%, 12rem)" autoFlow="auto-fit" className="tw:items-end tw:*:min-w-0" {...props} />
  );
}
