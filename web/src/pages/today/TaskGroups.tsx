import { Accordion } from "@mantine/core";
import { TaskRow } from "../../components/TaskRow";
import type { TaskGroup } from "./types/brief";

export function TaskGroups({
  groups,
  open,
  byProject = false,
}: {
  groups: TaskGroup[];
  open: number;
  byProject?: boolean;
}) {
  const nonempty = groups.filter(([, tasks]) => tasks.length);
  if (!nonempty.length) return null;
  return (
    <Accordion
      multiple
      defaultValue={nonempty.slice(0, open).map(([label]) => label)}
      classNames={{ control: "tw:px-0", content: "tw:px-0", item: "tw:border-rule" }}
    >
      {nonempty.map(([label, tasks]) => (
        <Accordion.Item value={label} key={label}>
          <Accordion.Control>
            <span className="tw:text-body tw:font-semibold">{label}</span>
            <span className="tw:text-caption tw:text-muted tw:ml-2 tw:tabular-nums">{tasks.length}</span>
          </Accordion.Control>
          <Accordion.Panel>
            <ul className="tw:list-none tw:m-0 tw:p-0">
              {tasks.map((task) => (
                <TaskRow key={task.id} task={task} showProject={!byProject} />
              ))}
            </ul>
          </Accordion.Panel>
        </Accordion.Item>
      ))}
    </Accordion>
  );
}
