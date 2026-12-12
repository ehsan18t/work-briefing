import type { Brief, TaskView } from "../../../../../shared/types";
import type { useBriefFilters } from "../hooks/useBriefFilters";
import type { rankTasks } from "../utils/tasks";

export type TaskBuckets = ReturnType<typeof rankTasks>;
export type BriefFilters = ReturnType<typeof useBriefFilters>;
export type BriefSection = { title: string; tasks: TaskView[]; subtitle?: string; showScope?: boolean };
export type TaskGroup = [string, TaskView[]];
export type AgendaData = Pick<Brief, "today" | "timezone" | "upcoming_meetings">;
