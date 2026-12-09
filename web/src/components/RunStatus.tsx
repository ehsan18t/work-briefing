import { Alert, Anchor, Badge, Button, Group, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconRefresh } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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

export function RunStatus() {
  const { latest, refresh } = useLatestRun();
  const active = latest ? ACTIVE_RUN.includes(latest.state) : false;
  return (
    <>
      <Group gap="sm">
        {latest && (
          <Group gap={6}>
            <Badge color={RUN_COLOR[latest.state] ?? "gray"} variant="light">
              {RUN_LABEL[latest.state] ?? latest.state}
              {latest.debug ? " · debug" : ""}
              {latest.backfill_days ? ` · ${latest.backfill_days}-day backfill` : ""}
            </Badge>
            <Text size="xs" c="dimmed">
              {active ? `since ${when(latest.created_at)}` : when(latest.finished_at || latest.created_at)}
            </Text>
            {latest.log_url && (
              <Anchor size="xs" href={latest.log_url} target="_blank" rel="noreferrer">
                log
              </Anchor>
            )}
          </Group>
        )}
        <Button
          size="xs"
          variant="light"
          leftSection={<IconRefresh size={16} />}
          loading={refresh.isPending || active}
          onClick={() => refresh.mutate({})}
        >
          Refresh now
        </Button>
      </Group>
      {latest?.problem && (
        <Alert color={latest.state === "failed" ? "red" : "yellow"} mt="sm" p="xs">
          <Text size="sm">{latest.problem}</Text>
        </Alert>
      )}
    </>
  );
}
