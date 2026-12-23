import { Anchor, Stack, Text } from "@mantine/core";
import { Link } from "@tanstack/react-router";
import { useHostedRunner } from "./hosted/hooks/useHostedRunner";

export function TranscriptRunEntry({ owner }: { owner: string }) {
  const { status, ready } = useHostedRunner(owner);
  return (
    <Stack gap="xs">
      <Text>
        Save your provider connections and choose their fallback order in a preset. Saving a preset sends no data and
        authorizes no spending. Interactive transcript extraction can use your preset after you choose a transcript,
        preview its destinations, and confirm that run.
      </Text>
      {ready && !status.isError ? (
        <Anchor renderRoot={(props) => <Link {...props} to="/" hash="transcript-actions" />}>
          Go to Today to run one transcript
        </Anchor>
      ) : (
        <Text size="sm">
          {status.isPending
            ? "Checking transcript runner…"
            : status.isError
              ? "Could not verify transcript runner availability."
              : "This workspace is not ready to run a transcript."}{" "}
          <Anchor renderRoot={(props) => <Link {...props} to="/settings" search={{ tab: "connections" }} />}>
            Check runner setup
          </Anchor>
        </Text>
      )}
    </Stack>
  );
}
