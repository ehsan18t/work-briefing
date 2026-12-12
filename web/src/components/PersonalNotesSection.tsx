import { Group, SimpleGrid, Stack } from "@mantine/core";
import type { PersonalNoteView } from "../../../shared/types";
import { SectionAddButton } from "../design-system/composites/layout/SectionAddButton";
import { usePersonalNotes } from "../features/personal/hooks/usePersonalNotes";
import { NoteEditorModal } from "../features/personal/NoteEditorModal";
import { PersonalNoteCard } from "../features/personal/PersonalNoteCard";
import { EmptyState } from "./EmptyState";
import { SectionHeader } from "./SectionHeader";

export function PersonalNotesSection({ notes }: { notes: PersonalNoteView[] }) {
  const { editing, edit, create, close } = usePersonalNotes();

  return (
    <Stack gap="xs">
      <Group justify="space-between" align="center" wrap="nowrap" gap="xs">
        <SectionHeader
          title="Lists & reference notes"
          count={notes.length}
          subtitle="Lists and notes stay separate from your task count."
        />
        <SectionAddButton label="New list" onClick={create} />
      </Group>
      {notes.length ? (
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
          {notes.map((n) => (
            <PersonalNoteCard key={n.id} note={n} onEdit={edit} />
          ))}
        </SimpleGrid>
      ) : (
        <EmptyState message="No personal lists yet. Add one here or ask your MCP agent to remember a list." />
      )}
      {editing && <NoteEditorModal note={editing} onClose={close} />}
    </Stack>
  );
}
