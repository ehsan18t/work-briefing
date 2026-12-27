import { Anchor, Text } from "@mantine/core";
import type { TaskDetail } from "../../../../shared/types";
import { evidenceOriginLabel, when } from "../../format";

const summary = "tw:cursor-pointer tw:py-3 tw:min-h-target tw:font-semibold tw:text-body";

export function TaskActivity({ detail, timezone }: { detail: TaskDetail; timezone: string | undefined }) {
  if (!detail.evidence.length && !detail.history.length) return null;
  const seen = new Map<string, number>();
  const evidenceItems = detail.evidence.map((e) => {
    const base = `${e.source}:${e.when}:${e.who}:${e.why ?? ""}:${e.excerpt}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { e, key: count === 1 ? base : `${base}#${count}` };
  });
  return (
    <div className="tw:border-y tw:border-rule tw:divide-y tw:divide-rule">
      {evidenceItems.length > 0 && (
        <details>
          <summary className={summary}>Evidence ({evidenceItems.length})</summary>
          {evidenceItems.map(({ e, key }) => (
            <div key={key} className="tw:pb-4">
              <Text size="xs" c="dimmed" className="wb-tabular tw:wrap-anywhere">
                {[evidenceOriginLabel(e.type), e.who, when(e.when, timezone)].filter(Boolean).join(" · ")}
              </Text>
              {e.link ? (
                <Anchor size="sm" fw={500} href={e.link} target="_blank" rel="noreferrer" className="tw:wrap-anywhere">
                  {e.title || e.source}
                </Anchor>
              ) : (
                <Text size="sm" fw={500} className="tw:wrap-anywhere">
                  {e.title || e.source}
                </Text>
              )}
              {e.why && (
                <Text size="sm" fw={500} className="tw:mt-1 tw:wrap-anywhere">
                  {e.why}
                </Text>
              )}
              {e.excerpt && (
                <Text size="sm" c="dimmed" className="tw:wrap-anywhere">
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
