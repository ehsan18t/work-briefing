import { Badge, Paper, Text, Title } from "@mantine/core";
import type { RunView } from "../../../../shared/types";
import { SOURCE_LABEL, SOURCE_STATE, when } from "../../format";

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/;

export function RunSources({ sources, tz }: { sources: RunView["sources"]; tz: string | undefined }) {
  if (!Object.keys(sources).length) return null;
  return (
    <Paper component="section" className="wb-card" p="lg">
      <Title order={2} size="h3" mb="sm">
        Sources
      </Title>
      <dl className="wb-run-sources">
        {Object.entries(sources).map(([name, s]) => (
          <div className="wb-run-source" key={name}>
            <Text component="dt" size="sm" fw={600}>
              {SOURCE_LABEL[name] ?? name}
            </Text>
            <dd>
              <Badge size="sm" color={SOURCE_STATE[s.state]?.color ?? "danger"} variant="light">
                {SOURCE_STATE[s.state]?.label ?? s.state}
              </Badge>
            </dd>
            <Text
              component="dd"
              size="sm"
              className="wb-tabular wb-wrap wb-run-source-detail"
              {...(s.state === "ok" ? { c: "dimmed" } : {})}
            >
              {ISO_TIME.test(s.detail) ? `Read up to ${when(s.detail, tz)}` : s.detail}
            </Text>
          </div>
        ))}
      </dl>
    </Paper>
  );
}
