import { Anchor, Button, Group, Text, Title } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconArrowRight, IconPlayerStop, IconRefresh } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import type { RunView } from "../../../shared/types";
import { ACTIVE_RUN, api } from "../api";
import { RUN_LABEL, when } from "../format";

/** The latest run, polled while it is active. A finished run refreshes the brief. */
export function useLatestRun(enabled = true) {
  const qc = useQueryClient();
  const runs = useQuery({
    queryKey: ["runs"],
    queryFn: api.runs,
    enabled,
    refetchInterval: (q) => (ACTIVE_RUN.includes(q.state.data?.runs[0]?.state ?? "") ? 4000 : false),
  });
  const latest = runs.data?.runs[0] ?? null;
  const last = useRef(latest?.state);
  useEffect(() => {
    if (last.current && ACTIVE_RUN.includes(last.current) && latest && !ACTIVE_RUN.includes(latest.state)) {
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["me"] });
    }
    last.current = latest?.state;
  }, [latest, qc]);
  const refresh = useMutation({
    mutationFn: (o: { debug?: boolean; backfillDays?: number }) => api.refresh(o.debug ?? false, o.backfillDays ?? 0),
    onSuccess: (d) => {
      qc.invalidateQueries({ queryKey: ["runs"] });
      if (!d.created) notifications.show({ message: "A refresh is already running." });
    },
    onError: (err: Error) => notifications.show({ color: "red", title: "Refresh not started", message: err.message }),
  });
  return { latest, refresh, loading: runs.isPending, error: runs.error };
}

/** Cancels a queued or running refresh; what it saved so far is kept. */
export function useCancelRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.cancelRun(id),
    onSuccess: (_result, id) => {
      qc.invalidateQueries({ queryKey: ["runs"] });
      qc.invalidateQueries({ queryKey: ["run", id] });
      notifications.show({ message: "Refresh cancelled. Anything it saved before stopping is kept." });
    },
    onError: (err: Error) => {
      qc.invalidateQueries({ queryKey: ["runs"] });
      notifications.show({ color: "red", title: "Not cancelled", message: err.message });
    },
  });
}

export function CancelRunButton({ id }: { id: string }) {
  const cancel = useCancelRun();
  return (
    <Button
      size="compact-xs"
      variant="subtle"
      color="red"
      leftSection={<IconPlayerStop size={13} stroke={1.9} />}
      loading={cancel.isPending}
      onClick={() => cancel.mutate(id)}
    >
      Cancel
    </Button>
  );
}

const DOT_COLOR: Record<string, string> = {
  queued: "var(--mantine-color-gray-5)",
  dispatched: "var(--mantine-color-brand-5)",
  running: "var(--mantine-color-brand-5)",
  succeeded: "var(--mantine-color-teal-5)",
  partial: "var(--mantine-color-yellow-5)",
  failed: "var(--mantine-color-red-5)",
  needs_update: "var(--mantine-color-orange-5)",
  cancelled: "var(--mantine-color-gray-5)",
};

export function RefreshBriefButton({ latest, refresh }: Pick<ReturnType<typeof useLatestRun>, "latest" | "refresh">) {
  const active = latest ? ACTIVE_RUN.includes(latest.state) : false;
  return (
    <Button
      className="wb-refresh-button"
      aria-label={active ? "Refreshing" : "Refresh"}
      size="sm"
      variant="default"
      leftSection={<IconRefresh size={17} stroke={1.9} />}
      loading={refresh.isPending || active}
      onClick={() => refresh.mutate({})}
    >
      <span className="wb-refresh-label">{active ? "Refreshing…" : "Refresh"}</span>
    </Button>
  );
}

export function RunStatus({
  latest,
  loading,
  error,
}: {
  latest: RunView | null;
  loading: boolean;
  error: Error | null;
}) {
  const qc = useQueryClient();
  const tz =
    qc.getQueryData<{ timezone?: string }>(["brief"])?.timezone ??
    qc.getQueryData<{ timezone?: string }>(["me"])?.timezone;
  const active = latest ? ACTIVE_RUN.includes(latest.state) : false;
  return (
    <section className="wb-refresh-status-block">
      <Title order={2}>Latest refresh</Title>
      {latest ? (
        <>
          <div className="wb-refresh-status" role="status">
            <Group gap={8} wrap="nowrap" align="center">
              <span
                className="wb-live-dot"
                data-active={active || undefined}
                style={{ backgroundColor: DOT_COLOR[latest.state] ?? "var(--mantine-color-gray-5)" }}
              />
              <Text fw={600} size="sm">
                {latest.state === "succeeded" ? "Up to date" : (RUN_LABEL[latest.state] ?? latest.state)}
              </Text>
            </Group>
            <Text size="xs" c="dimmed" className="wb-tabular">
              {active ? `Started ${when(latest.created_at, tz)}` : when(latest.finished_at || latest.created_at, tz)}
              {latest.debug ? " · Debug" : ""}
              {latest.backfill_days ? ` · ${latest.backfill_days}-day backfill` : ""}
            </Text>
            {active && latest.stage && (
              <Text size="xs" c="dimmed">
                {latest.stage}
              </Text>
            )}
            {latest.problem && (
              <Text size="xs" c={latest.state === "failed" ? "red" : "dimmed"}>
                {latest.problem}
              </Text>
            )}
          </div>
          <Group justify="space-between" gap={6}>
            <Anchor
              className="wb-inline-link"
              renderRoot={(props) => <Link {...props} to="/runs/$runId" params={{ runId: latest.id }} />}
            >
              View refresh log <IconArrowRight size={15} stroke={1.8} />
            </Anchor>
            {active && <CancelRunButton id={latest.id} />}
          </Group>
        </>
      ) : (
        <Text size="sm" c="dimmed" role={error ? "alert" : "status"}>
          {error ? "Refresh history is unavailable." : loading ? "Checking refresh history…" : "No refreshes yet."}
        </Text>
      )}
    </section>
  );
}
