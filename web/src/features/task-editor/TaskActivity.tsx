import { Anchor, Text } from "@mantine/core";
import type { TaskDetail } from "../../../../shared/types";
import { when } from "../../format";

const summary = "tw:cursor-pointer tw:py-3 tw:min-h-target tw:font-semibold tw:text-body";

export function TaskActivity({ detail, timezone }: { detail: TaskDetail; timezone: string | undefined }) {
  if (!detail.evidence.length && !detail.history.length) return null;
  return (
    <div className="tw:border-y tw:border-rule tw:divide-y tw:divide-rule">
      {detail.evidence.length > 0 && (
        <details>
          <summary className={summary}>Evidence ({detail.evidence.length})</summary>
          {detail.evidence.map((e) => (
            <div key={e.source} className="tw:pb-4">
              <Text size="xs" c="dimmed">
                {[e.type, e.who, when(e.when, timezone)].filter(Boolean).join(" · ")}
              </Text>
              {e.link ? (
                <Anchor size="sm" fw={500} href={e.link} target="_blank" rel="noreferrer">
                  {e.title || e.source}
                </Anchor>
              ) : (
                <Text size="sm" fw={500}>
                  {e.title || e.source}
                </Text>
              )}
              {e.excerpt && (
                <Text size="sm" c="dimmed">
                  {e.excerpt}
                </Text>
              )}
            </div>
          ))}
        </details>
      )}
      {detail.history.length > 0 && (
        <details>
          <summary className={summary}>History ({detail.history.length})</summary>
          {detail.history.map((h) => (
            <div key={`${h.at}-${h.action}`} className="tw:pb-4">
              <Text size="sm" fw={500}>
                {h.action} by {h.actor}
              </Text>
              <Text size="xs" c="dimmed" className="tw:tabular-nums">
                {[
                  when(h.at, timezone),
                  ...Object.entries(h.changes).map(
                    ([key, value]) => `${key} · ${value === null ? "cleared" : String(value)}`,
                  ),
                ].join(" · ")}
              </Text>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}
