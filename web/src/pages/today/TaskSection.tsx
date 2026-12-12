import { Text, Title } from "@mantine/core";
import { TaskRow } from "../../components/TaskRow";
import type { BriefSection } from "./types/brief";

export function TaskSection({ title, tasks, subtitle, showScope = true }: BriefSection) {
  if (!tasks.length) return null;
  return (
    <section>
      <Title order={3} size="sm" className="tw:flex tw:items-baseline tw:gap-2">
        {title}
        <span className="tw:font-normal tw:text-caption tw:text-muted tw:tabular-nums">{tasks.length}</span>
      </Title>
      {subtitle && (
        <Text size="xs" c="dimmed">
          {subtitle}
        </Text>
      )}
      <ul className="tw:list-none tw:m-0 tw:p-0">
        {tasks.map((task) => (
          <TaskRow key={task.id} task={task} showScope={showScope} />
        ))}
      </ul>
    </section>
  );
}
