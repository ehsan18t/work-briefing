import dayjs from "dayjs";
import { useEffect, useRef, useState } from "react";
import { PRIORITY_LEVELS } from "../../../../../shared/types";
import { PRIORITY_META } from "../../../format";
import type { TaskMenuProps, TaskMenuView } from "../types/taskRow";

export function useTaskMenu({ row, task }: TaskMenuProps) {
  const [view, setView] = useState<TaskMenuView | null>(null);
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (view) first.current?.focus({ preventScroll: true });
  }, [view]);

  const today = dayjs(row.today);
  const nextWeekday = (target: number) => (target - today.day() + 7) % 7 || 7;
  const schedule = (label: string, offset: number) => ({
    label,
    select: () => row.plan(today.add(offset, "day").format("YYYY-MM-DD")),
  });
  return {
    view,
    first,
    change: (open: boolean) => setView(open ? "actions" : null),
    back: () => setView(view === "calendar" ? "schedule" : "actions"),
    showPriority: () => setView("priority"),
    showSchedule: () => setView("schedule"),
    showCalendar: () => setView("calendar"),
    chooseDate: (date: string | null) => {
      if (!date) return;
      setView(null);
      row.plan(date);
    },
    clear: () => row.plan(null),
    reset: () => row.setPriority(""),
    priorities: PRIORITY_LEVELS.map((value) => ({
      value,
      label: PRIORITY_META[value]?.label ?? value,
      selected: value === task.priority,
      select: () => row.setPriority(value),
    })),
    dates: [
      schedule("Today", 0),
      schedule("Tomorrow", 1),
      schedule("Friday", nextWeekday(5)),
      schedule("Next Monday", nextWeekday(1)),
    ],
  };
}
