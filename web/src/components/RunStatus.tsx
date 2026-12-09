import { Alert, Anchor, Badge, Button, Group, Paper, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconPlayerStop, IconRefresh } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { ACTIVE_RUN, api } from "../api";
import { RUN_COLOR, RUN_LABEL, when } from "../format";

/** The latest run, polled while it is active. A finished run refreshes the brief. */
export function useLatestRun() {
  const qc = useQueryClient();
  const runs = useQuery({
    queryKey: ["runs"],
    queryFn: api.runs,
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
  return { latest, refresh, loading: runs.isPending };
}

/** Cancels a queued or running refresh; what it saved so far is kept. */
export function useCancelRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.cancelRun(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["runs"] });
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

export function RunStatus() {
  const { latest, refresh } = useLatestRun();
  const active = latest ? ACTIVE_RUN.includes(latest.state) : false;
  return (
    <>
      <Group gap="xs" wrap="wrap" justify="flex-end">
        {latest && (
          <Paper px="xs" py={4} radius="md" className="wb-card">
            <Group gap={8} wrap="nowrap">
              <span
                className="wb-live-dot"
                data-active={active ? "true" : undefined}
                style={{ backgroundColor: DOT_COLOR[latest.state] ?? "var(--mantine-color-gray-5)" }}
              />
              <Badge size="xs" color={RUN_COLOR[latest.state] ?? "gray"} variant="light">
                {RUN_LABEL[latest.state] ?? latest.state}
                {latest.debug ? " · debug" : ""}
                {latest.backfill_days ? ` · ${latest.backfill_days}d` : ""}
              </Badge>
              <Text size="xs" c="dimmed" className="wb-tabular">
                {active ? `since ${when(latest.created_at)}` : when(latest.finished_at || latest.created_at)}
              </Text>
              <Anchor
                size="xs"
                fw={500}
                renderRoot={(props) => <Link {...props} to="/runs/$runId" params={{ runId: latest.id }} />}
              >
                Log
              </Anchor>
              {active && <CancelRunButton id={latest.id} />}
            </Group>
          </Paper>
        )}
        <Button
          size="xs"
          variant="light"
          leftSection={<IconRefresh size={15} stroke={1.9} />}
          loading={refresh.isPending || active}
          onClick={() => refresh.mutate({})}
        >
          Refresh
        </Button>
      </Group>
      {latest?.problem && (
        <Alert color={latest.state === "failed" ? "red" : "yellow"} mt="xs" p="xs">
          <Text size="xs">{latest.problem}</Text>
        </Alert>
      )}
    </>
  );
}
