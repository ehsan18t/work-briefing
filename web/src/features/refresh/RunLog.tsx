import { Code, Group, Paper, ScrollArea, Text, Title } from "@mantine/core";

export function RunLog({ log, active }: { log: string | undefined; active: boolean }) {
  return (
    <Paper component="section" className="wb-card" p="lg">
      <Group justify="space-between" mb="sm" wrap="wrap" gap="xs">
        <Title order={2} size="h3">
          Log
        </Title>
        <Text size="xs" c="dimmed">
          Stages and problems only, stored in your database. Times are UTC.
        </Text>
      </Group>
      {log ? (
        <ScrollArea.Autosize mah={520}>
          <Code block className="tw:whitespace-pre-wrap tw:wrap-anywhere tw:text-caption">
            {log}
          </Code>
        </ScrollArea.Autosize>
      ) : (
        <Text size="sm" c="dimmed">
          {active
            ? "Once the job starts, the log updates about once a minute."
            : "No log for this run. Logs are available for the last 20 runs that support logging."}
        </Text>
      )}
    </Paper>
  );
}
