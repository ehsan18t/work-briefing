import { Anchor, Badge, Stack, Text } from "@mantine/core";
import { Link } from "@tanstack/react-router";
import styles from "./AiSettings.module.css";
import { useHostedRunner } from "./hosted/hooks/useHostedRunner";

export function TranscriptRunEntry({ owner }: { owner: string }) {
  const { status, ready } = useHostedRunner(owner);
  return (
    <Stack gap="xs">
      <Text size="sm" c="dimmed">
        Connect AI providers, organize fallback presets, and choose which preset each task uses.
      </Text>
      <div className={styles.statusStrip}>
        {ready && !status.isError ? (
          <>
            <Badge color="success" variant="light">
              Transcript runner ready
            </Badge>
            <Anchor size="sm" renderRoot={(props) => <Link {...props} to="/" hash="transcript-actions" />}>
              Go to Today to run one transcript
            </Anchor>
          </>
        ) : (
          <>
            <Badge color={status.isError ? "warning" : "neutral"} variant="light">
              {status.isPending
                ? "Checking runner…"
                : status.isError
                  ? "Runner status unavailable"
                  : "Hosted runner off"}
            </Badge>
            <Anchor
              size="sm"
              c="dimmed"
              renderRoot={(props) => <Link {...props} to="/settings" search={{ tab: "connections" }} />}
            >
              Runner setup
            </Anchor>
          </>
        )}
      </div>
    </Stack>
  );
}
