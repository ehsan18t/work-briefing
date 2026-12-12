import {
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Button,
  Group,
  Loader,
  Paper,
  Stack,
  Text,
  Tooltip,
  useMatches,
} from "@mantine/core";
import { IconArrowLeft, IconBrandGithub, IconExternalLink } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { LoadError } from "../design-system/composites/layout/LoadError";
import { PageHeader } from "../design-system/composites/layout/PageHeader";
import { SummaryList } from "../design-system/composites/layout/SummaryList";
import { CancelRunButton } from "../features/refresh/CancelRunButton";
import { useRun } from "../features/refresh/hooks/useRun";
import { RunLog } from "../features/refresh/RunLog";
import { RunSources } from "../features/refresh/RunSources";
import { RUN_COLOR, RUN_LABEL, when } from "../format";

const COUNT_LABEL: Record<string, string> = {
  backfill_days: "Backfill days",
  written: "Rows saved",
  kept_remote: "Website edits kept",
  pending_ai: "Items waiting for the AI",
  pending_transcripts: "Transcripts waiting",
};

export function Run() {
  const { run, tz, active, loading, error, retry } = useRun();
  const compact = useMatches({ base: true, sm: false });
  return (
    <div className="wb-page wb-inner-page tw:wrap-anywhere tw:mx-auto">
      <Anchor
        className="wb-inline-link"
        renderRoot={(props) => <Link {...props} to="/settings" search={{ tab: "connections" }} hash="runs" />}
      >
        <Group gap={4}>
          <IconArrowLeft size={14} stroke={2} /> All runs
        </Group>
      </Anchor>
      {loading && (
        <div className="wb-loading" role="status">
          <Loader size="sm" /> Loading refresh…
        </div>
      )}
      {error && <LoadError title="Refresh details unavailable" message={error.message} onRetry={retry} />}
      {run && (
        <>
          <Stack gap={0}>
            <PageHeader
              title={`Refresh · ${when(run.created_at, tz)}`}
              action={
                run.log_url &&
                (compact ? (
                  <Tooltip label="GitHub Actions run">
                    <ActionIcon
                      component="a"
                      variant="subtle"
                      aria-label="GitHub Actions run"
                      href={run.log_url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <IconBrandGithub size={20} aria-hidden />
                    </ActionIcon>
                  </Tooltip>
                ) : (
                  <Button
                    variant="default"
                    component="a"
                    href={run.log_url}
                    target="_blank"
                    rel="noreferrer"
                    rightSection={<IconExternalLink size={15} stroke={1.9} />}
                  >
                    GitHub Actions run
                  </Button>
                ))
              }
            />
            <Group gap="xs" wrap="wrap" mt={6} role="status">
              <Badge color={RUN_COLOR[run.state] ?? "neutral"} variant="light">
                {RUN_LABEL[run.state] ?? run.state}
              </Badge>
              <Text size="sm" c="dimmed" className="wb-tabular">
                {run.trigger}
                {run.debug ? " · debug" : ""}
                {run.backfill_days ? ` · ${run.backfill_days}-day backfill` : ""}
                {active && run.stage ? ` · now: ${run.stage}` : ""}
                {run.finished_at ? ` · Ended ${when(run.finished_at, tz)}` : ""}
              </Text>
              {active && <CancelRunButton id={run.id} />}
            </Group>
          </Stack>

          {run.problem && (
            <Alert color={run.state === "failed" ? "danger" : "warning"}>
              <Text size="sm">{run.problem}</Text>
            </Alert>
          )}

          {Object.keys(run.counts).length > 0 && (
            <Paper className="wb-card" px="md" py="sm">
              <SummaryList
                items={Object.entries(run.counts).map(([k, v]) => ({
                  label: COUNT_LABEL[k] ?? k,
                  value: v.toLocaleString(),
                }))}
              />
            </Paper>
          )}

          <RunSources sources={run.sources} tz={tz} />
          <RunLog log={run.log} active={active} />
        </>
      )}
    </div>
  );
}
