import type { TaskView } from "../../../../../shared/types";
import type { useTaskRow } from "../hooks/useTaskRow";

export type TaskRowProps = {
  task: TaskView;
  showReason?: boolean;
  showProject?: boolean;
  showScope?: boolean;
};

export type TaskMenuView = "actions" | "priority" | "schedule" | "calendar";
export type TaskMenuProps = {
  task: TaskView;
  row: ReturnType<typeof useTaskRow>;
  details: string;
};
