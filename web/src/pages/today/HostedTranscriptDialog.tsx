import { Button, Group, NativeSelect, Stack, Text } from "@mantine/core";
import type { HostedRunnerStatus } from "../../../../shared/ai_hosted_run_api";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { HostedTranscriptPreview } from "./HostedTranscriptPreview";
import { HostedTranscriptResultPanel } from "./HostedTranscriptResultPanel";
import { SAVED_TRANSCRIPT_BINDING, useHostedTranscript } from "./hooks/useHostedTranscript";

export function HostedTranscriptDialog({
  owner,
  status,
  enrolled,
  busy,
}: {
  owner: string;
  status: HostedRunnerStatus | undefined;
  enrolled: boolean;
  busy: boolean;
}) {
  const h = useHostedTranscript(owner, status, enrolled, busy);
  if (!enrolled && !h.uncertain && !h.run && !h.pendingStart && !h.predecessorBlocked && !h.working) return null;
  return (
    <>
      <Button
        id="transcript-actions"
        variant="default"
        onClick={h.show}
        disabled={h.checkingRun || (busy && h.canPreview)}
      >
        {h.canPreview ? "Run transcript with AI" : "Transcript run status"}
      </Button>
      <ResponsiveDialog
        title="Run one transcript with AI"
        opened={h.open}
        onClose={h.close}
        closeOnEscape={!h.working}
        closeOnClickOutside={false}
        closeButtonProps={{ disabled: h.working }}
        size="lg"
      >
        <Stack gap="md">
          {h.run ? (
            <>
              <Text role="status">
                Transcript run: {h.run.state}.{h.run.state === "held" ? " No automatic retry." : ""}
              </Text>
              <Text size="sm">Run ID: {h.run.id}</Text>
              <Group>
                <Button disabled={h.working} variant="default" onClick={h.refresh}>
                  Check status
                </Button>
                {h.run.state !== "cancelled" && h.run.state !== "complete" && (
                  <Button color="danger" variant="subtle" disabled={h.working || h.cancelUnknown} onClick={h.cancel}>
                    {h.confirmCancel ? "Confirm cancellation" : "Cancel this run"}
                  </Button>
                )}
                {["complete", "cancelled"].includes(h.run.state) && <Button onClick={h.finish}>Done</Button>}
              </Group>
            </>
          ) : h.pendingStart ? (
            <>
              <Text role="status">
                An unqueued transcript start is waiting. Checking status will not start it again.
              </Text>
              {h.pendingConfirmed && (
                <Text role="status">
                  Cancel this unqueued start? If it already queued, no run will be cancelled here.
                </Text>
              )}
              <Group>
                <Button disabled={h.working || h.checkingRun} variant="default" onClick={h.refresh}>
                  Check status
                </Button>
                <Button
                  disabled={h.working || h.checkingRun || h.pendingCancelDisabled}
                  variant="subtle"
                  color="danger"
                  onClick={h.abandonPending}
                >
                  {h.pendingConfirmed ? "Confirm unqueued cancellation" : "Cancel unqueued start"}
                </Button>
              </Group>
            </>
          ) : h.uncertain ? (
            <>
              <Text role="status">Start outcome unknown. Checking status does not start another run.</Text>
              <Button disabled={h.working} variant="default" onClick={h.refresh}>
                Check status
              </Button>
            </>
          ) : !h.canPreview ? (
            <>
              <Text role="status">
                {h.checkingRun
                  ? "Checking transcript run status…"
                  : h.currentUnavailable
                    ? "Transcript run status could not be verified."
                    : "New transcript runs are unavailable."}
              </Text>
              <Button
                disabled={h.working || h.checkingRun || (!enrolled && !h.predecessorBlocked)}
                variant="default"
                onClick={h.refresh}
              >
                Check status
              </Button>
            </>
          ) : (
            <>
              <Text size="sm">
                This action extracts one transcript. It does not run task extraction or evidence review.
              </Text>
              {h.options && (
                <>
                  <NativeSelect
                    label="Transcript"
                    disabled={h.working}
                    value={h.source}
                    onChange={(e) => h.change("source", e.currentTarget.value)}
                    data={[
                      { value: "", label: "Choose a transcript" },
                      ...h.options.sources.map((s) => ({
                        value: s.id,
                        label: h.options?.sources.some((other) => other.id !== s.id && other.label === s.label)
                          ? `${s.label} (${s.id})`
                          : s.label,
                      })),
                    ]}
                  />
                  {!h.options.sources.length && (
                    <Text size="sm" role="status">
                      No eligible transcripts.
                    </Text>
                  )}
                  <NativeSelect
                    label="One-run preset"
                    disabled={h.working}
                    value={h.preset}
                    onChange={(e) => h.change("preset", e.currentTarget.value)}
                    data={[
                      { value: "", label: "Choose a preset" },
                      ...(h.boundPreset
                        ? [
                            {
                              value: SAVED_TRANSCRIPT_BINDING,
                              label: `Use saved binding: ${h.boundPreset.name}${
                                h.options.presets.some(
                                  (p) => p.id !== h.boundPreset?.id && p.name === h.boundPreset?.name,
                                )
                                  ? ` (${h.boundPreset.id})`
                                  : ""
                              }`,
                            },
                          ]
                        : []),
                      ...h.options.presets.map((p) => ({
                        value: p.id,
                        label: h.options?.presets.some((other) => other.id !== p.id && other.name === p.name)
                          ? `${p.name} (${p.id})`
                          : p.name,
                      })),
                    ]}
                  />
                </>
              )}
              {!h.options && !h.working && (
                <Button disabled={busy} variant="default" onClick={h.loadOptions}>
                  Load transcript choices
                </Button>
              )}
              {h.options && !h.preview && (
                <Button disabled={!h.source || !h.selectedPreset || h.working || busy} onClick={h.inspect}>
                  Preview destinations
                </Button>
              )}
              {h.preview && (
                <>
                  <HostedTranscriptPreview preview={h.preview} />
                  <Group>
                    {h.expired ? (
                      <>
                        <Text role="status">Preview expired.</Text>
                        <Button variant="default" onClick={h.resetPreview}>
                          Start a new preview
                        </Button>
                      </>
                    ) : !h.consent ? (
                      <Button
                        disabled={h.working || busy || h.preview.capability !== "ready_to_confirm"}
                        onClick={h.confirm}
                      >
                        Confirm destinations and data
                      </Button>
                    ) : (
                      <Button disabled={h.working || busy} onClick={h.start}>
                        Start transcript run
                      </Button>
                    )}
                  </Group>
                </>
              )}
            </>
          )}
          {h.open && enrolled && (
            <HostedTranscriptResultPanel
              key={JSON.stringify([owner, h.run?.id, h.run?.state])}
              owner={owner}
              run={h.run?.state === "complete" ? h.run.id : null}
            />
          )}
          {h.working && <Text role="status">Checking…</Text>}
          {h.notice && (
            <Text role="alert" c="danger">
              {h.notice}
            </Text>
          )}
        </Stack>
      </ResponsiveDialog>
    </>
  );
}
