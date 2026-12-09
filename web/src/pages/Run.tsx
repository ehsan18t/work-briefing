import { Alert, Anchor, Badge, Code, Group, Loader, Paper, ScrollArea, Stack, Table, Text, Title } from "@mantine/core";
import { IconArrowLeft } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { ACTIVE_RUN, api } from "../api";
import { CancelRunButton } from "../components/RunStatus";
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
  const q = useQuery({
    queryKey: ["run", runId],
    queryFn: () => api.run(runId),
    refetchInterval: (query) => (ACTIVE_RUN.includes(query.state.data?.run.state ?? "") ? 4000 : false),
  });
  const run = q.data?.run;
  const active = run ? ACTIVE_RUN.includes(run.state) : false;

  return (
    <Stack gap="md" maw={1000}>
      <Anchor size="sm" renderRoot={(props) => <Link {...props} to="/settings" search={{ tab: "connections" }} />}>
        <Group gap={4}>
          <IconArrowLeft size={14} /> All runs
        </Group>
      </Anchor>
      {q.isPending && <Loader />}
      {q.error && <Alert color="red">{q.error.message}</Alert>}
      {run && (
        <>
          <Group justify="space-between" align="flex-start">
            <Stack gap={4}>
              <Title order={2}>Refresh {when(run.created_at)}</Title>
              <Group gap="xs">
                <Badge color={RUN_COLOR[run.state] ?? "gray"} variant="light">
                  {RUN_LABEL[run.state] ?? run.state}
                </Badge>
                <Text size="sm" c="dimmed">
                  {run.trigger}
                  {run.debug ? " · debug" : ""}
                  {run.backfill_days ? ` · ${run.backfill_days}-day backfill` : ""}
                  {active && run.stage ? ` · now: ${run.stage}` : ""}
                  {run.finished_at ? ` · finished ${when(run.finished_at)}` : ""}
                </Text>
                {active && <CancelRunButton id={run.id} />}
              </Group>
            </Stack>
            {run.log_url && (
              <Anchor size="sm" href={run.log_url} target="_blank" rel="noreferrer">
                GitHub Actions run
              </Anchor>
            )}
          </Group>

          {run.problem && (
            <Alert color={run.state === "failed" ? "red" : "yellow"}>
              <Text size="sm">{run.problem}</Text>
            </Alert>
          )}

          {Object.keys(run.sources).length > 0 && (
            <Paper withBorder p="md">
              <Title order={4} mb="xs">
                Sources
              </Title>
              <Table>
                <Table.Tbody>
                  {Object.entries(run.sources).map(([name, s]) => (
                    <Table.Tr key={name}>
                      <Table.Td w={170}>
                        <Text size="sm" fw={500}>
                          {SOURCE_LABEL[name] ?? name}
                        </Text>
                      </Table.Td>
                      <Table.Td w={150}>
                        <Badge size="sm" color={SOURCE_STATE[s.state]?.color ?? "red"} variant="light">
                          {SOURCE_STATE[s.state]?.label ?? s.state}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        <Text
                          size="sm"
                          {...(s.state === "ok" ? { c: "dimmed" } : {})}
                          style={{ wordBreak: "break-word" }}
                        >
                          {ISO_TIME.test(s.detail) ? `Read up to ${when(s.detail)}` : s.detail}
                        </Text>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Paper>
          )}

          {Object.keys(run.counts).length > 0 && (
            <Group gap="lg">
              {Object.entries(run.counts).map(([k, v]) => (
                <Stack key={k} gap={0}>
                  <Text size="xs" c="dimmed">
                    {COUNT_LABEL[k] ?? k}
                  </Text>
                  <Text fw={600}>{v.toLocaleString()}</Text>
                </Stack>
              ))}
            </Group>
          )}

          <Paper withBorder p="md">
            <Group justify="space-between" mb="xs">
              <Title order={4}>Log</Title>
              <Text size="xs" c="dimmed">
                Stages and problems only, in your own database. Times are UTC.
              </Text>
            </Group>
            {run.log ? (
              <ScrollArea.Autosize mah={520}>
                <Code block style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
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
    </Stack>
  );
}
