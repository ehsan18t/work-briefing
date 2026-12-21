import { Stack, Text } from "@mantine/core";
import { useHostedRunner } from "../ai/hosted/hooks/useHostedRunner";
import { HostedTranscriptVerification } from "./HostedTranscriptVerification";

export function HostedAiRunner({ owner }: { owner: string }) {
  const { status, ready } = useHostedRunner(owner);
  // Old or unavailable status endpoints do not imply the new path is enabled.
  if (!status.data || status.isError) return null;
  const s = status.data;
  return (
    <Stack gap={2}>
      <Text fw={600}>Hosted transcript runner</Text>
      <Text size="sm">
        {ready
          ? "Verified for one-transcript runs."
          : s.reason === "runner_update"
            ? "Runner update required."
            : s.runtime === "paused"
              ? "Hosted transcript runs are paused."
              : s.reason === "unverified"
                ? "Runner release has not been verified."
                : "Hosted transcript runs are off."}
      </Text>
      {s.repository && (
        <Text size="sm" c="dimmed">
          Repository: {s.repository}
        </Text>
      )}
      {s.release_tag && (
        <Text size="sm" c="dimmed">
          Release: {s.release_tag}
          {s.release_sha ? ` · ${s.release_sha}` : ""}
        </Text>
      )}
      <Text size="xs" c="dimmed">
        A connected repository or saved preset alone does not authorize an AI run.
      </Text>
      {s.enrolled && s.transcript_verification === true && (
        <HostedTranscriptVerification
          owner={owner}
          key={owner}
          enabled={status.isSuccess && status.fetchStatus === "idle"}
        />
      )}
    </Stack>
  );
}
