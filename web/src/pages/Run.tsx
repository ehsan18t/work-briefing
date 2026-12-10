import {
  Alert,
  Anchor,
  Badge,
  Button,
  Code,
  Group,
  Loader,
  Paper,
  ScrollArea,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { IconArrowLeft, IconExternalLink } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { ACTIVE_RUN, api } from "../api";
import { CancelRunButton } from "../components/RunStatus";
import { PageHeader, StatTile } from "../components/ui";
import { RUN_COLOR, RUN_LABEL, SOURCE_LABEL, SOURCE_STATE, when } from "../format";

const route = getRouteApi("/runs/$runId");
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/;

const COUNT_LABEL: Record<string, string> = {
  backfill_days: "Backfill days",
  written: "Rows saved",
  kept_remote: "Edits kept from the website",
  pending_ai: "Items waiting for the AI",
  pending_transcripts: "Transcripts waiting",
};

/** One refresh: what each source did, and the private log of stages and problems. */
export function RunPage() {
  const { runId } = route.useParams();
  const qc = useQueryClient();
  const tz =
    qc.getQueryData<{ timezone?: string }>(["brief"])?.timezone ??
    qc.getQueryData<{ timezone?: string }>(["me"])?.timezone;
  const q = useQuery({
    queryKey: ["run", runId],
    queryFn: () => api.run(runId),
    refetchInterval: (query) => (ACTIVE_RUN.includes(query.state.data?.run.state ?? "") ? 4000 : false),
  });
  const run = q.data?.run;
  const active = run ? ACTIVE_RUN.includes(run.state) : false;

  return (
    <div className="wb-page wb-inner-page">
      <Anchor
        className="wb-inline-link"
        renderRoot={(props) => <Link {...props} to="/settings" search={{ tab: "connections" }} />}
      >
        <Group gap={4}>
          <IconArrowLeft size={14} stroke={2} /> All runs
        </Group>
      </Anchor>
      {q.isPending && (
        <div className="wb-loading" role="status">
          <Loader size="sm" /> Loading refresh…
        </div>
      )}
      {q.error && (
        <Alert title="Refresh details unavailable" color="red">
          <Text size="sm">{q.error.message}</Text>
          <Button variant="light" color="red" size="xs" mt="xs" onClick={() => q.refetch()}>
            Try again
          </Button>
        </Alert>
      )}
      {run && (
        <>
          <Stack gap={0}>
            <PageHeader
              title={`Refresh · ${when(run.created_at, tz)}`}
              action={
                run.log_url && (
                  <Button
                    size="sm"
                    variant="default"
                    component="a"
                    href={run.log_url}
                    target="_blank"
                    rel="noreferrer"
                    rightSection={<IconExternalLink size={15} stroke={1.9} />}
                  >
                    GitHub Actions run
                  </Button>
                )
              }
            />
            <Group gap="xs" wrap="wrap" mt={6}>
              <Badge color={RUN_COLOR[run.state] ?? "gray"} variant="light">
                {RUN_LABEL[run.state] ?? run.state}
              </Badge>
              <Text size="sm" c="dimmed" className="wb-tabular">
                {run.trigger}
                {run.debug ? " · debug" : ""}
                {run.backfill_days ? ` · ${run.backfill_days}-day backfill` : ""}
                {active && run.stage ? ` · now: ${run.stage}` : ""}
                {run.finished_at ? ` · finished ${when(run.finished_at, tz)}` : ""}
              </Text>
              {active && <CancelRunButton id={run.id} />}
            </Group>
          </Stack>

          {run.problem && (
            <Alert color={run.state === "failed" ? "red" : "yellow"}>
              <Text size="sm">{run.problem}</Text>
            </Alert>
          )}

          {Object.keys(run.counts).length > 0 && (
            <Group gap="sm" wrap="wrap">
              {Object.entries(run.counts).map(([k, v]) => (
                <StatTile key={k} label={COUNT_LABEL[k] ?? k} value={v} />
              ))}
            </Group>
          )}

          {Object.keys(run.sources).length > 0 && (
            <Paper component="section" className="wb-card wb-settings-section">
              <Title order={2} size="h3" mb="sm">
                Sources
              </Title>
              <dl className="wb-run-sources">
                {Object.entries(run.sources).map(([name, s]) => (
                  <div className="wb-run-source" key={name}>
                    <Text component="dt" size="sm" fw={600}>
                      {SOURCE_LABEL[name] ?? name}
                    </Text>
                    <dd>
                      <Badge size="sm" color={SOURCE_STATE[s.state]?.color ?? "red"} variant="light">
                        {SOURCE_STATE[s.state]?.label ?? s.state}
                      </Badge>
                    </dd>
                    <Text
                      component="dd"
                      size="sm"
                      className="wb-tabular wb-wrap wb-run-source-detail"
                      {...(s.state === "ok" ? { c: "dimmed" } : {})}
                    >
                      {ISO_TIME.test(s.detail) ? `Read up to ${when(s.detail, tz)}` : s.detail}
                    </Text>
                  </div>
                ))}
              </dl>
            </Paper>
          )}

          <Paper component="section" className="wb-card wb-settings-section">
            <Group justify="space-between" mb="sm" wrap="wrap" gap="xs">
              <Title order={2} size="h3">
                Log
              </Title>
              <Text size="xs" c="dimmed">
                Stages and problems only, stored in your database. Times are UTC.
              </Text>
            </Group>
            {run.log ? (
              <ScrollArea.Autosize mah={520}>
                <Code block style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: "0.8rem" }}>
                  {run.log}
                </Code>
              </ScrollArea.Autosize>
            ) : (
              <Text size="sm" c="dimmed">
                {active
                  ? "The log appears once the job starts; it updates about once a minute."
                  : "No log for this run. Runs before the log was added, and older than the newest 20, have none."}
              </Text>
            )}
          </Paper>
        </>
      )}
    </div>
  );
}
