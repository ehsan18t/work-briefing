import { Paper, Stack, UnstyledButton } from "@mantine/core";
import type { MeetingPrepBullet } from "../../../../shared/types";
import { SectionHeader } from "../../components/SectionHeader";
import type { MeetingPrepListProps } from "./types/context";

const TASK_REF_RE = /^T-\d+$/;

function dedupeBullets(bullets: MeetingPrepBullet[]) {
  const seen = new Map<string, number>();
  return bullets.map((bullet) => {
    const count = (seen.get(bullet.text) ?? 0) + 1;
    seen.set(bullet.text, count);
    const taskRefs = [...new Set(bullet.refs.map((ref) => ref.trim()).filter((ref) => TASK_REF_RE.test(ref)))];
    return {
      key: count === 1 ? bullet.text : `${bullet.text}#${count}`,
      text: bullet.text,
      taskRefs,
    };
  });
}

export function MeetingPrepList({ bullets, onSelectTask }: MeetingPrepListProps) {
  const items = dedupeBullets(bullets);
  return (
    <Stack gap="xs">
      <SectionHeader title="Key prep points" count={items.length} />
      <Paper p="sm" radius="md" className="wb-surface-subtle">
        <ul className="tw:m-0 tw:pl-4 tw:grid tw:gap-2 tw:list-disc">
          {items.map((item) => (
            <li key={item.key} className="tw:text-body tw:leading-relaxed tw:text-ink tw:wrap-anywhere">
              <span>{item.text}</span>
              {item.taskRefs.length > 0 && (
                <span className="tw:ml-1.5 tw:inline-flex tw:flex-wrap tw:items-center tw:gap-1 tw:align-middle">
                  {item.taskRefs.map((ref) => (
                    <UnstyledButton
                      key={ref}
                      type="button"
                      aria-label={`Open task ${ref}`}
                      onClick={() => onSelectTask(ref)}
                      className="wb-mono tw:inline-flex tw:items-center tw:rounded-sm tw:border tw:border-rule tw:bg-tint tw:px-1.5 tw:py-0.5 tw:text-caption tw:font-medium tw:text-accent tw:leading-tight tw:transition-colors tw:hover:border-accent tw:focus-visible:outline-2 tw:focus-visible:outline-accent tw:focus-visible:outline-offset-2"
                    >
                      {ref}
                    </UnstyledButton>
                  ))}
                </span>
              )}
            </li>
          ))}
        </ul>
      </Paper>
    </Stack>
  );
}
