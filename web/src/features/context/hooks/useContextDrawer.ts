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
  const event = isMeeting ? meetingQuery.data?.event : undefined;
  const seriesMeetings = isMeeting ? (meetingQuery.data?.series_meetings ?? []) : [];
  const data = active.data;
  const heading = isMeeting ? "Meeting context" : "Context and memory";
  const subtitle = isMeeting ? event?.title || fallbackTitle || "" : (query ?? "");

  return {
    isMeeting,
    heading,
    subtitle,
    event,
    seriesMeetings,
    data,
    isPending: active.isPending,
    error: active.error,
    openTask: (id: string) => () => onSelectTask(id),
  };
}
