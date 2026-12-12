import type { TaskView } from "../../../../../shared/types";

export type TaskDraft = Pick<
  TaskView,
  "title" | "scope" | "priority" | "planned_date" | "due_date" | "repeat_rule" | "project" | "notes"
>;
