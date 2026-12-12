import type { PersonalNoteView, ReminderView, RepeatRule } from "../../../../../shared/types";

export type PersonalNoteCardProps = {
  note: PersonalNoteView;
  onEdit: (note: PersonalNoteView) => void;
};

export type NoteEditorProps = {
  note: PersonalNoteView | "new";
  onClose: () => void;
};

export type NoteDraft = Pick<PersonalNoteView, "title" | "body" | "pinned" | "revision">;

export type ReminderRowProps = { reminder: ReminderView; timezone: string };

export type AddReminderProps = { timezone: string; onClose: () => void };

export type ReminderDraft = {
  title: string;
  date: string;
  time: string;
  repeat: RepeatRule | null;
  notes: string;
};
