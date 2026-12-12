import { Anchor, Box, Group, Text, Title } from "@mantine/core";
import { IconArrowRight } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import type { RunView } from "../../../../shared/types";
import { ACTIVE_RUN } from "../../api";
import { RUN_COLOR, RUN_LABEL, when } from "../../format";
import { CancelRunButton } from "./CancelRunButton";

export function RunStatus({
  latest,
  tz,
  loading,
  error,
}: {
  tz: string | undefined;
  latest: RunView | null;
  loading: boolean;
  error: Error | null;
}) {
  const active = latest ? ACTIVE_RUN.includes(latest.state) : false;
  return (
    <section className="wb-refresh-status-block">
      <Title order={2}>Latest refresh</Title>
      {latest ? (
        <>
          <div className="wb-refresh-status" role="status">
            <Group gap={8} wrap="nowrap" align="center">
              <Box
                component="span"
                className="wb-live-dot"
                data-active={active || undefined}
                bg={RUN_COLOR[latest.state] ?? "neutral"}
              />
              <Text fw={600} size="sm">
                {latest.state === "succeeded" ? "Up to date" : (RUN_LABEL[latest.state] ?? latest.state)}
              </Text>
            </Group>
            <Text size="xs" c="dimmed" className="wb-tabular">
              {active ? `Started ${when(latest.created_at, tz)}` : when(latest.finished_at || latest.created_at, tz)}
              {latest.debug ? " · Debug" : ""}
              {latest.backfill_days ? ` · ${latest.backfill_days}-day backfill` : ""}
            </Text>
            {active && latest.stage && (
              <Text size="xs" c="dimmed">
                {latest.stage}
              </Text>
            )}
            {latest.problem && (
              <Text size="xs" c={latest.state === "failed" ? "danger" : "dimmed"}>
                {latest.problem}
              </Text>
            )}
          </div>
          <Group justify="space-between" gap={6}>
            <Anchor
              className="wb-inline-link"
              renderRoot={(props) => <Link {...props} to="/runs/$runId" params={{ runId: latest.id }} />}
            >
              View refresh log <IconArrowRight size={15} stroke={1.8} />
            </Anchor>
            {active && <CancelRunButton id={latest.id} />}
          </Group>
        </>
      ) : (
        <Text size="sm" c="dimmed" role={error ? "alert" : "status"}>
          {error ? "Refresh history is unavailable." : loading ? "Checking refresh history…" : "No refreshes yet."}
        </Text>
      )}
    </section>
  );
}
