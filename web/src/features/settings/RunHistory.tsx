import { Alert, Anchor, Badge, Button, Group, Loader, Stack, Text, TextInput } from "@mantine/core";
import { IconBug, IconHistory } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { ACTIVE_RUN } from "../../api";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { HelpField } from "../../design-system/composites/layout/HelpField";
import { LoadError } from "../../design-system/composites/layout/LoadError";
import { RUN_COLOR, RUN_LABEL, SOURCE_LABEL, SOURCE_STATE, when } from "../../format";
import { CancelRunButton } from "../refresh/CancelRunButton";
import { useRunHistory } from "./hooks/useRunHistory";
import { Section } from "./Section";

export function RunHistory({ tz }: { tz: string }) {
  const { runs, refresh, debugOpen, setDebugOpen, backfill, validDays, startDebug, startBackfill, changeDays } =
    useRunHistory();
  return (
    <Section id="runs" title="Runs" description="Recent refreshes and how each source went.">
      <Group align="flex-end">
        <HelpField label="Backfill (1–90 days)" help="Read this many days back, then process">
          {(id) => (
            <TextInput
              id={id}
              type="number"
              inputMode="numeric"
              min={1}
              max={90}
              step={1}
              required
              w={200}
              value={backfill}
              onChange={(event) => changeDays(event.currentTarget.value)}
              error={validDays ? null : "Enter 1 to 90 whole days."}
            />
          )}
        </HelpField>
        <Button
          variant="light"
          leftSection={<IconHistory aria-hidden />}
          loading={refresh.isPending}
          disabled={!validDays}
          onClick={startBackfill}
        >
          Backfill now
        </Button>
        <Button variant="default" leftSection={<IconBug aria-hidden />} onClick={() => setDebugOpen(true)}>
          Run once with debug logs
        </Button>
      </Group>
      <Text size="xs" c="dimmed">
        A backfill reads every source from that day on. Model quota caps how much is processed per day; the rest waits
        for the next refresh.
      </Text>
      <ResponsiveDialog opened={debugOpen} onClose={() => setDebugOpen(false)} title="Run once with debug logs">
        <Stack>
          <Alert color="danger">
            The run's GitHub Actions log is public. Debug mode prints titles, provider errors and tracebacks from your
            data. Use it with a test account.
          </Alert>
          <Button color="danger" onClick={startDebug}>
            Start a debug run
          </Button>
        </Stack>
      </ResponsiveDialog>

      {runs.error && (
        <LoadError title="Could not load runs" message={runs.error.message} onRetry={() => runs.refetch()} />
      )}
      {runs.isPending && <Loader size="sm" />}
      {runs.data &&
        (runs.data.runs.length ? (
          <Stack gap="md">
            {runs.data.runs.map((r) => (
              <article key={r.id}>
                <Group gap="xs" justify="space-between">
                  <Anchor
                    size="sm"
                    renderRoot={(props) => <Link {...props} to="/runs/$runId" params={{ runId: r.id }} />}
                  >
                    {when(r.created_at, tz)}
                  </Anchor>

                  <Group gap="xs">
                    <Badge color={RUN_COLOR[r.state] ?? "neutral"} variant="light">
                      {RUN_LABEL[r.state] ?? r.state}
                    </Badge>
                    {ACTIVE_RUN.includes(r.state) && <CancelRunButton id={r.id} />}
                  </Group>
                </Group>
                <Text size="xs" c="dimmed">
                  {r.trigger}
                  {r.debug ? " · debug" : ""}
                </Text>
                {r.problem && (
                  <Text size="xs" c="dimmed">
                    {r.problem}
                  </Text>
                )}
                <Group gap={4}>
                  {Object.entries(r.sources).map(([name, s]) => (
                    <Badge
                      key={name}
                      size="xs"
                      variant="light"
                      color={SOURCE_STATE[s.state]?.color ?? "danger"}
                      title={s.detail}
                    >
                      {SOURCE_LABEL[name] ?? name}
                    </Badge>
                  ))}
                </Group>
              </article>
            ))}
          </Stack>
        ) : (
          <Text size="sm" c="dimmed">
            No runs yet.
          </Text>
        ))}
    </Section>
  );
}
