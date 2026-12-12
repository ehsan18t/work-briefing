import { Button, Group, Loader, Title } from "@mantine/core";
import { IconRefresh } from "@tabler/icons-react";
import dayjs from "dayjs";
import { LoadError } from "../design-system/composites/layout/LoadError";
import { RunStatus } from "../features/refresh/RunStatus";
import { Agenda } from "./today/Agenda";
import { BriefQueue } from "./today/BriefQueue";
import { BriefWarnings } from "./today/BriefWarnings";
import { useToday } from "./today/hooks/useToday";
import styles from "./today/Today.module.css";

export function Today() {
  const { brief, run, workOnly, tasks, stats, loading, error, retry } = useToday();
  return (
    <div className="tw:@container tw:grid tw:gap-4 tw:items-start tw:*:min-w-0">
      <header className={styles.header}>
        <div className="tw:flex tw:flex-col tw:@xl:flex-row tw:@xl:items-baseline tw:@xl:gap-3">
          <Title order={1} className="tw:tracking-heading tw:font-heading">
            Today
          </Title>
          {brief && (
            <time className="tw:text-muted tw:text-body" dateTime={brief.today}>
              <span className="tw:hidden tw:@xs:inline">{dayjs(brief.today).format("dddd, D MMMM")}</span>
              <span className="tw:@xs:hidden">{dayjs(brief.today).format("ddd, D MMM")}</span>
            </time>
          )}
        </div>
        {brief && (
          <dl className={styles.summary} aria-label="Task summary">
            {stats.map(({ value, label }) => (
              <div key={label} className="tw:flex tw:flex-row-reverse tw:gap-1">
                <dt>{label}</dt>
                <dd className="tw:m-0 tw:font-semibold tw:text-ink tw:tabular-nums">{value.toLocaleString()}</dd>
              </div>
            ))}
          </dl>
        )}
        {!workOnly && (
          <Button
            variant="default"
            leftSection={<IconRefresh size={17} stroke={1.9} />}
            loading={run.refresh.isPending || run.active}
            onClick={run.start}
          >
            {run.active ? "Refreshing…" : "Refresh"}
          </Button>
        )}
      </header>
      {!workOnly && <BriefWarnings />}
      {loading && (
        <Group role="status">
          <Loader size="sm" />
          Loading brief…
        </Group>
      )}
      {error && (
        <LoadError
          title="Brief unavailable"
          message={workOnly ? "Could not load work tasks." : error.message}
          onRetry={retry}
        />
      )}
      <div className={styles.workspace}>
        {brief && <BriefQueue brief={brief} tasks={tasks} />}
        {!workOnly && (
          <Agenda brief={brief}>
            <RunStatus tz={brief?.timezone} latest={run.latest} loading={run.loading} error={run.error} />
          </Agenda>
        )}
      </div>
    </div>
  );
}
