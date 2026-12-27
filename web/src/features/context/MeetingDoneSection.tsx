import { Stack, Text, UnstyledButton } from "@mantine/core";
import { SectionHeader } from "../../components/SectionHeader";
import { day } from "../../format";
import type { MeetingDoneSectionProps } from "./types/context";

export function MeetingDoneSection({ tasks, timezone, onSelectTask }: MeetingDoneSectionProps) {
  return (
    <Stack gap="xs">
      <SectionHeader title="Done since last session" count={tasks.length} />
      <Stack gap={2}>
        {tasks.map((task) => {
          const meta = [task.id, task.completed_at ? day(task.completed_at, timezone) : ""].filter(Boolean).join(" · ");
          return (
            <UnstyledButton
              key={task.id}
              type="button"
              onClick={() => onSelectTask(task.id)}
              className="wb-row tw:w-full tw:px-2 tw:py-1.5 tw:text-left"
            >
              <div className="tw:flex tw:flex-wrap tw:items-baseline tw:justify-between tw:gap-x-3 tw:gap-y-0.5">
                <Text size="xs" className="tw:text-ink tw:wrap-anywhere">
                  ✓ {task.title}
                </Text>
                {meta && (
                  <Text size="xs" c="dimmed" className="wb-tabular tw:shrink-0">
                    {meta}
                  </Text>
                )}
              </div>
            </UnstyledButton>
          );
        })}
      </Stack>
    </Stack>
  );
}
