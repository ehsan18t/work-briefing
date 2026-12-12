import { useDisclosure } from "@mantine/hooks";
import { useNavigate } from "@tanstack/react-router";
import dayjs from "dayjs";
import { useEffect, useState } from "react";
import { day, meetingTime } from "../../../format";
import type { AgendaData } from "../types/brief";

function dayHeading(d: string, today: string): string {
  if (d === today) return `Today · ${day(d)}`;
  if (d === dayjs(today).add(1, "day").format("YYYY-MM-DD")) return `Tomorrow · ${day(d)}`;
  return day(d);
}

export function useAgenda(brief: AgendaData | undefined) {
  const [expanded, { toggle }] = useDisclosure();
  const navigate = useNavigate();
  const meetings = brief?.upcoming_meetings ?? [];
  const days = [...Map.groupBy(meetings, (m) => m.day)].map(([date, list]) => ({
    date,
    heading: dayHeading(date, brief?.today ?? ""),
    list,
  }));
  // The brief also contains all-day events and recently finished meetings.
  const [now, setNow] = useState(Date.now);
  const next =
    meetings.find((m) => !m.all_day && (!m.end || Date.parse(m.end) > now)) ?? meetings.find((m) => m.all_day);
  const end = next?.end;
  useEffect(() => {
    if (!end || next?.all_day) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Date.parse(end) - Date.now() + 1);
    return () => window.clearTimeout(timer);
  }, [end, next?.all_day]);
  const nextTime =
    next && brief
      ? [
          next.day !== brief.today ? dayjs(next.day).format("ddd") : "",
          meetingTime(next.start, "", brief.timezone, next.all_day),
        ]
          .filter(Boolean)
          .join(" ")
      : "";
  const contextFor = (title: string) => () =>
    navigate({ to: ".", search: (prev) => ({ ...prev, ctx: title }), resetScroll: false });
  return { expanded, toggle, days, next, nextTime, contextFor };
}
