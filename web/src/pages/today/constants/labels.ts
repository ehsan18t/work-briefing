import { type ClosedNoteView, type NoteType, PRIORITY_LEVELS, type Tier } from "../../../../../shared/types";
import { PRIORITY_META } from "../../../format";
export const TIER_LABEL: Record<Tier, string> = {
  now: "Now",
  today: "Today",
  week: "This week",
  stale: "Still relevant?",
  handed_off: "Handed off, in QA",
  later: "Later",
};

export const priorities = [
  { value: "ALL", label: "All priorities" },
  ...PRIORITY_LEVELS.map((p) => ({ value: p, label: PRIORITY_META[p]?.label ?? p })),
  { value: "auto", label: "Auto / unset" },
];

export const NOTE_SECTIONS: { type: NoteType; title: string; help: string }[] = [
  {
    type: "info",
    title: "Info",
    help: "Check off when handled. Stays in Completed for 30 days.",
  },
  { type: "announcement", title: "Worth knowing", help: "Decisions and team updates." },
  { type: "learning", title: "Learning", help: "Shared links, docs, and tools." },
];

export const CLOSED_NOTE_TYPE_LABEL: Record<ClosedNoteView["type"], string> = {
  waiting: "Waiting",
  info: "Info",
  announcement: "Worth knowing",
  learning: "Learning",
};
