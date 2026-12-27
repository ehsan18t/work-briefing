import { Anchor, Paper, Stack, Text } from "@mantine/core";
import { IconExternalLink } from "@tabler/icons-react";
import type { Evidence } from "../../../../shared/types";
import { evidenceOriginLabel, when } from "../../format";

export function TaskSourceCard({ evidence, timezone }: { evidence: Evidence; timezone: string | undefined }) {
  const meta = [evidenceOriginLabel(evidence.type), evidence.who, when(evidence.when, timezone)]
    .filter(Boolean)
    .join(" · ");
  const label = evidence.title || evidence.source;
  return (
    <section aria-label="Primary source">
      <Paper p="sm" radius="md" className="wb-surface-subtle">
        <Stack gap="xs">
          {meta && (
            <Text size="xs" c="dimmed" className="wb-tabular tw:wrap-anywhere">
              {meta}
            </Text>
          )}
          {evidence.why && (
            <Text size="sm" fw={500} className="tw:wrap-anywhere">
              {evidence.why}
            </Text>
          )}
          {evidence.excerpt && (
            <blockquote className="tw:m-0 tw:border-l-2 tw:border-accent tw:pl-3 tw:text-body tw:leading-relaxed tw:text-ink tw:wrap-anywhere">
              {evidence.excerpt}
            </blockquote>
          )}
          {evidence.link ? (
            <Anchor
              href={evidence.link}
              target="_blank"
              rel="noreferrer"
              size="sm"
              fw={500}
              className="tw:inline-flex tw:w-fit tw:min-h-target tw:items-center tw:gap-1.5 tw:wrap-anywhere"
            >
              <span>{label}</span>
              <IconExternalLink size={16} aria-hidden="true" className="tw:shrink-0" />
            </Anchor>
          ) : (
            label && (
              <Text size="sm" fw={500} className="tw:wrap-anywhere">
                {label}
              </Text>
            )
          )}
        </Stack>
      </Paper>
    </section>
  );
}
