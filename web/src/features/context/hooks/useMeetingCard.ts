import { useDisclosure } from "@mantine/hooks";
import type { MeetingMemory } from "../../../../../shared/types";

export function useMeetingCard(meeting: MeetingMemory) {
  const hasStructured = Boolean(
    meeting.summary ||
      meeting.decisions.length ||
      meeting.my_action_items.length ||
      meeting.waiting_on_others.length ||
      meeting.open_questions.length,
  );
  // Auto-open formatted Quick/Full notes when no structured AI summary exists yet.
  const [notesOpen, { toggle: toggleNotes }] = useDisclosure(!hasStructured && Boolean(meeting.note_tab));
  return { notesOpen, toggleNotes };
}
