import type { DatesRangeValue } from "@mantine/dates";
import dayjs from "dayjs";
import { useRef, useState } from "react";
import type { PreviewState } from "../../types/PreviewState";
import styles from "../Fields.module.css";

export function useSchedule(state: PreviewState) {
  const workshop = useRef<HTMLButtonElement>(null);
  const registration = useRef<HTMLButtonElement>(null);
  const [day, setDay] = useState<string | null>(state === "empty" || state === "error" ? null : "2027-02-20");
  const [range, setRange] = useState<DatesRangeValue<string>>(
    state === "empty" ? [null, null] : ["2027-02-01", "2027-02-15"],
  );
  const today = dayjs().format("YYYY-MM-DD");
  return {
    workshop: {
      ref: workshop,
      value: day,
      "aria-description": day ? dayjs(day).format("D MMMM YYYY") : undefined,
      onChange: setDay,
      error: state === "error" && !day ? "Choose a workshop date." : null,
      getDayProps: (date: string) => ({
        "aria-pressed": date === day,
        "aria-current": date === today && ("date" as const),
      }),
      clearButtonProps: {
        className: styles.clear,
        "aria-label": "Clear workshop date",
        onClickCapture: () => workshop.current?.focus(),
      },
    },
    registration: {
      ref: registration,
      value: range,
      "aria-description":
        range[0] && range[1] ? range.map((date) => dayjs(date).format("D MMMM YYYY")).join(" to ") : undefined,
      onChange: setRange,
      getDayProps: (date: string) => ({
        "aria-pressed": range.includes(date),
        "aria-current": date === today && ("date" as const),
      }),
      clearButtonProps: {
        className: styles.clear,
        "aria-label": "Clear registration dates",
        onClickCapture: () => registration.current?.focus(),
      },
    },
  };
}
