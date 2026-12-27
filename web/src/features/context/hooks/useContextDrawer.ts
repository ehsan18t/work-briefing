import { useQuery } from "@tanstack/react-query";
import type { ContextBundle, MeetingContextBundle } from "../../../../../shared/types";
import { api } from "../../../api";
import type { ContextDrawerProps } from "../types/context";

export function useContextDrawer({ eventId, fallbackTitle, query, onSelectTask }: ContextDrawerProps) {
  const isMeeting = Boolean(eventId);
  const meetingQuery = useQuery<MeetingContextBundle>({
    queryKey: ["context", "meeting", eventId ?? ""],
    queryFn: () => api.meetingContext(eventId ?? ""),
    enabled: Boolean(eventId),
  });
  const searchQuery = useQuery<ContextBundle>({
    queryKey: ["context", query ?? ""],
    queryFn: () => api.context(query ?? ""),
    enabled: !eventId && Boolean(query?.trim()),
  });

  const active = isMeeting ? meetingQuery : searchQuery;
  const meetingData = isMeeting ? meetingQuery.data : undefined;
  const event = meetingData?.event;
  const seriesMeetings = meetingData?.series_meetings ?? [];
  const latestSeriesMeeting = seriesMeetings[0];
  const olderSeriesMeetings = seriesMeetings.slice(1);
  const briefMode = meetingData?.brief_mode;
  const prepBullets = meetingData?.prep_bullets ?? [];
  const taskReasons = meetingData?.task_reasons ?? {};
  const waitingReasons = meetingData?.waiting_reasons ?? {};
  const doneSinceLast = meetingData?.done_since_last ?? [];
  const data = active.data;
  const heading = isMeeting ? "Meeting context" : "Context and memory";
  const subtitle = isMeeting ? event?.title || fallbackTitle || "" : (query ?? "");

  return {
    isMeeting,
    heading,
    subtitle,
    event,
    seriesMeetings,
    latestSeriesMeeting,
    olderSeriesMeetings,
    briefMode,
    prepBullets,
    taskReasons,
    waitingReasons,
    doneSinceLast,
    data,
    isPending: active.isPending,
    error: active.error,
    openTask: (id: string) => () => onSelectTask(id),
  };
}
