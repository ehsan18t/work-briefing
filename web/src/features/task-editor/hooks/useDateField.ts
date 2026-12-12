import { useRef } from "react";
import styles from "../TaskEditor.module.css";

export function useDateField(label: string) {
  const ref = useRef<HTMLButtonElement>(null);
  return {
    ref,
    clearable: true,
    withCellSpacing: false,
    valueFormat: "D MMM YYYY",
    ariaLabels: {
      nextMonth: "Next month",
      previousMonth: "Previous month",
      nextYear: "Next year",
      previousYear: "Previous year",
      nextDecade: "Next decade",
      previousDecade: "Previous decade",
    },
    popoverProps: { classNames: { dropdown: styles.calendar }, position: "bottom" as const },
    classNames: {
      day: styles.day,
      calendarHeader: "tw:max-w-none",
      calendarHeaderControl: "tw:min-h-target tw:min-w-target",
      calendarHeaderLevel: "tw:min-h-target",
      monthsListControl: "tw:min-h-target",
      yearsListControl: "tw:min-h-target",
    },
    clearButtonProps: {
      "aria-label": `Clear ${label.toLowerCase()}`,
      tabIndex: 0,
      "aria-hidden": false,
      onClickCapture: () => ref.current?.focus(),
    },
  };
}
