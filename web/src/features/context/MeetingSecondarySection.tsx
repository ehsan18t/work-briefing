import { Stack } from "@mantine/core";
import { IconChevronDown } from "@tabler/icons-react";
import { SectionHeader } from "../../components/SectionHeader";
import type { MeetingSecondarySectionProps } from "./types/context";

export function MeetingSecondarySection({ title, count, collapsed, children }: MeetingSecondarySectionProps) {
  if (!collapsed) {
    return (
      <Stack gap="xs">
        <SectionHeader title={title} count={count} />
        {children}
      </Stack>
    );
  }
  return (
    <details className="tw:group tw:rounded-md tw:border tw:border-rule tw:bg-surface">
      <summary className="tw:flex tw:min-h-target tw:cursor-pointer tw:select-none tw:list-none tw:items-center tw:justify-between tw:gap-2 tw:rounded-md tw:px-3 tw:py-2 tw:text-body tw:font-medium tw:text-ink tw:hover:bg-tint tw:focus-visible:outline-2 tw:focus-visible:outline-accent tw:focus-visible:outline-offset-[-2px] tw:[&::-webkit-details-marker]:hidden">
        <span className="tw:flex tw:min-w-0 tw:items-center tw:gap-2">
          <span className="tw:truncate">{title}</span>
          <span className="wb-count wb-tabular">{count}</span>
        </span>
        <IconChevronDown
          size={16}
          aria-hidden
          className="tw:shrink-0 tw:text-muted tw:transition-transform tw:group-open:rotate-180"
        />
      </summary>
      <Stack gap="xs" p="xs" pt={0}>
        {children}
      </Stack>
    </details>
  );
}
