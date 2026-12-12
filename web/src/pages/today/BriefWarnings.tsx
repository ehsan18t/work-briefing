import { Alert, Anchor, Group, Stack, Text } from "@mantine/core";
import { Link } from "@tanstack/react-router";
import { SOURCE_LABEL, SOURCE_STATE } from "../../format";
import { useBriefWarnings } from "./hooks/useBriefWarnings";

export function BriefWarnings() {
  const warnings = useBriefWarnings();
  if (!warnings) return null;
  const { hints, run, problems } = warnings;
  return (
    <>
      {hints.length > 0 && (
        <Alert title="Finish setting up">
          <Stack gap={4}>
            {hints.map((h) => (
              <Text size="sm" key={h.text}>
                {h.text}{" "}
                <Anchor
                  size="sm"
                  fw={500}
                  renderRoot={(props) => <Link {...props} to="/settings" search={{ tab: h.tab }} />}
                >
                  Open settings
                </Anchor>
              </Text>
            ))}
          </Stack>
        </Alert>
      )}
      {run && problems.length > 0 && (
        <Stack gap={4} role="status">
          {problems.map(([key, source]) => (
            <Group key={key} gap="xs" wrap="nowrap" align="flex-start">
              <Text size="sm" fw={600} c="var(--wb-warning)">
                {SOURCE_LABEL[key] ?? key} · {SOURCE_STATE[source.state]?.label ?? source.state}
              </Text>
              {source.detail && (
                <Text size="xs" c="dimmed" lineClamp={2}>
                  {source.detail}
                </Text>
              )}
            </Group>
          ))}
          <Anchor size="sm" renderRoot={(props) => <Link {...props} to="/runs/$runId" params={{ runId: run.id }} />}>
            See refresh details and log
          </Anchor>
        </Stack>
      )}
    </>
  );
}
