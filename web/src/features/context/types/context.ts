import type { ReactNode } from "react";
import type {
  ContextBundle,
  MeetingMemory,
  MeetingPrepBullet,
  MeetingTaskReason,
  TaskView,
} from "../../../../../shared/types";

export type NoteInline =
  | { id: string; kind: "text"; text: string }
  | { id: string; kind: "bold"; text: string }
  | { id: string; kind: "link"; label: string; href: string };

export type NoteBullet = {
  id: string;
  owner: string;
  spans: NoteInline[];
};

export type NoteBlock =
  | { id: string; kind: "heading"; level: 2 | 3; text: string }
  | { id: string; kind: "paragraph"; spans: NoteInline[] }
  | { id: string; kind: "list"; items: NoteBullet[] };

export type NoteMarkdownProps = {
  body: string;
};

export type MeetingCardProps = {
  meeting: MeetingMemory;
  timezone: string;
};

export type MeetingPrepListProps = {
  bullets: MeetingPrepBullet[];
  onSelectTask: (id: string) => void;
};

export type MeetingCommitmentRowProps = {
  task: TaskView;
  timezone: string;
  reason: MeetingTaskReason | undefined;
  onOpen: () => void;
};

export type MeetingWaitingRowProps = {
  item: ContextBundle["waiting_on_others"][number];
  timezone: string;
  reason: string | undefined;
};

export type MeetingDoneSectionProps = {
  tasks: TaskView[];
  timezone: string;
  onSelectTask: (id: string) => void;
};

export type MeetingSecondarySectionProps = {
  title: string;
  count: number;
  collapsed: boolean;
  children: ReactNode;
};

export type ContextDrawerProps = {
  eventId?: string | undefined;
  fallbackTitle?: string | undefined;
  query?: string | undefined;
  timezone?: string | undefined;
  onClose: () => void;
  onSelectTask: (id: string) => void;
  onSearchByTitle?: (() => void) | undefined;
};
