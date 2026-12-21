import { Button, Group, Stack, Text } from "@mantine/core";
import { IconRefresh } from "@tabler/icons-react";
import { useId } from "react";
import type { RunView } from "../../../../shared/types";
import { ACTIVE_RUN } from "../../api";
import { useHostedRunner } from "../../features/ai/hosted/hooks/useHostedRunner";
import { HostedTranscriptDialog } from "./HostedTranscriptDialog";
import type { useSyncOnly } from "./hooks/useSyncOnly";
import { syncOnlyFeedback } from "./syncOnlyFeedback";

export function TodayRunActions({
  latest,
  refreshing,
  onRefresh,
  sync,
}: {
  latest: RunView | null;
  refreshing: boolean;
  onRefresh: () => void;
  sync: ReturnType<typeof useSyncOnly>;
}) {
  const hosted = useHostedRunner(sync.owner);
  const hint = useId();
  const active = ACTIVE_RUN.includes(latest?.state ?? "");
  const sourceActive = active && latest?.ai_mode === "sources_only";
  const busy = active || refreshing || sync.request.isPending;
  const notice = syncOnlyFeedback(sync.request.error, sync.request.data, latest);
  return (
    <Stack gap={4}>
      <Group gap="xs">
        {hosted.legacy && (
          <Button
            variant="default"
            leftSection={<IconRefresh size={17} stroke={1.9} />}
            disabled={busy}
            loading={refreshing || (active && !sourceActive)}
            onClick={() => {
              sync.reset();
              onRefresh();
            }}
          >
            {active && !sourceActive ? "Refreshing…" : "Refresh"}
          </Button>
        )}
        {!!sync.owner && (
          <HostedTranscriptDialog
            key={sync.owner}
            owner={sync.owner}
            status={hosted.ready ? hosted.status.data : undefined}
            enrolled={hosted.enrolled}
            busy={busy}
          />
        )}
        {hosted.enrolled && !hosted.ready && (
          <Text size="sm" role="status">
            Transcript AI is unavailable. Sync only does not run AI.
          </Text>
        )}
        {!hosted.legacy && !hosted.enrolled && (
          <Text size="sm" role="status">
            {hosted.status.isFetching ? "Checking AI availability…" : "AI availability could not be verified."}
          </Text>
        )}
        {sync.visible && (
          <Button
            variant="default"
            aria-describedby={hint}
            disabled={busy}
            loading={sync.request.isPending}
            onClick={() => sync.start(busy)}
          >
            {sourceActive ? "Syncing sources…" : "Sync only"}
          </Button>
        )}
      </Group>
      {sync.visible && (
        <>
          <Text id={hint} size="xs" c="dimmed">
            Sync only updates sources without running AI.
          </Text>
          {notice && (
            <Text size="sm" role={notice.alert ? "alert" : "status"} c={notice.alert ? "danger" : "dimmed"}>
              {notice.text}
            </Text>
          )}
        </>
      )}
    </Stack>
  );
}
