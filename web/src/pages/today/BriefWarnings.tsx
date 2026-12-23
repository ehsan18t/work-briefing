import { Alert, Anchor, Badge, Group, Stack, Text } from "@mantine/core";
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
        <Alert color="warning" variant="light" role="status">
          <Stack gap="xs">
            {problems.map(([key, source]) => (
              <Stack key={key} gap={2}>
                <Group gap="xs" wrap="wrap" align="center">
                  <Text size="sm" fw={600}>
                    {SOURCE_LABEL[key] ?? key}
                  </Text>
                  <Badge size="sm" color={SOURCE_STATE[source.state]?.color ?? "warning"} variant="light">
                    {SOURCE_STATE[source.state]?.label ?? source.state}
                  </Badge>
                </Group>
                {source.detail && (
                  <Text size="xs" c="dimmed" lineClamp={2} className="tw:wrap-anywhere">
                    {source.detail}
                  </Text>
                )}
              </Stack>
            ))}
            <Anchor
              size="sm"
              fw={500}
              renderRoot={(props) => <Link {...props} to="/runs/$runId" params={{ runId: run.id }} />}
            >
              See refresh details and log
            </Anchor>
          </Stack>
        </Alert>
      )}
    </>
  );
}
