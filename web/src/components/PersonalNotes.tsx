import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Group,
  Paper,
  SimpleGrid,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
  Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconEdit, IconPin, IconPinFilled, IconPlus, IconTrash } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { parseChecklist } from "../../../shared/checklist";
import type { PersonalNoteView } from "../../../shared/types";
import { ApiError, api } from "../api";
import { ResponsiveDialog } from "../design-system/composites/dialogs/ResponsiveDialog";
import { CompletionCheckbox } from "../design-system/primitives/CompletionCheckbox";
import { EmptyState, SectionHeader } from "./ui";

function PersonalNoteCard({ note, onEdit }: { note: PersonalNoteView; onEdit: (note: PersonalNoteView) => void }) {
  const qc = useQueryClient();
  const [newItem, setNewItem] = useState("");
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["brief"] });
    qc.invalidateQueries({ queryKey: ["personal-notes"] });
    qc.invalidateQueries({ queryKey: ["context"] });
  };
  const update = useMutation({
    mutationFn: (patch: Parameters<typeof api.editPersonalNote>[1]) => api.editPersonalNote(note.id, patch),
    onSuccess: (_data, vars) => {
      if (vars.add_items?.length) setNewItem("");
    },
    onError: (err: Error) => notifications.show({ color: "danger", title: "Not saved", message: err.message }),
    onSettled: invalidate,
  });
  const remove = useMutation({
    mutationFn: () => api.deletePersonalNote(note.id),
    onSuccess: () => notifications.show({ message: `Deleted ${note.title}` }),
    onError: (err: Error) => notifications.show({ color: "danger", title: "Not deleted", message: err.message }),
    onSettled: invalidate,
  });

  const checklist = parseChecklist(note.body);
  const plainLines = note.body.split(/\r?\n/).filter((l) => l.trim() && !/^\s*[-*]\s+\[[ xX]\]\s+/.test(l));

  return (
    <Paper p="sm" radius="md" className="wb-card">
      <Stack gap="xs">
        <Group justify="space-between" align="flex-start" wrap="nowrap" gap="xs">
          <Group gap={6} wrap="wrap" style={{ minWidth: 0, flex: 1 }}>
            <Text fw={600} size="sm" lh={1.35}>
              {note.title}
            </Text>
            {note.checklist.total > 0 && (
              <Badge
                size="xs"
                variant="light"
                color={note.checklist.done === note.checklist.total ? "success" : "accent"}
                className="wb-tabular"
              >
                {note.checklist.done}/{note.checklist.total}
              </Badge>
            )}
          </Group>
          <Group gap={2} wrap="nowrap">
            <Tooltip label={note.pinned ? "Unpin" : "Pin to top"}>
              <ActionIcon
                size="sm"
                variant="subtle"
                color={note.pinned ? "accent" : "neutral"}
                aria-label={note.pinned ? "Unpin" : "Pin"}
                onClick={() => update.mutate({ pinned: !note.pinned })}
              >
                {note.pinned ? <IconPinFilled size={15} /> : <IconPin size={15} stroke={1.8} />}
              </ActionIcon>
            </Tooltip>
            <Tooltip label="Edit note">
              <ActionIcon
                size="sm"
                variant="subtle"
                color="neutral"
                aria-label="Edit note"
                onClick={() => onEdit(note)}
              >
                <IconEdit size={15} stroke={1.8} />
              </ActionIcon>
            </Tooltip>
            <Tooltip label="Delete">
              <ActionIcon
                size="sm"
                variant="subtle"
                color="danger"
                aria-label="Delete note"
                onClick={() => {
                  if (window.confirm(`Delete "${note.title}"?`)) remove.mutate();
                }}
              >
                <IconTrash size={15} stroke={1.8} />
              </ActionIcon>
            </Tooltip>
          </Group>
        </Group>

        {plainLines.length > 0 && (
          <Text size="xs" c="dimmed" style={{ whiteSpace: "pre-wrap" }} lh={1.5}>
            {plainLines.join("\n")}
          </Text>
        )}

        {checklist.length > 0 && (
          <Stack gap={5}>
            {checklist.map((item) => (
              <CompletionCheckbox
                key={`${item.index}-${item.text}`}
                checked={item.checked}
                disabled={update.isPending}
                label={
                  <Text size="xs" {...(item.checked ? { td: "line-through", c: "dimmed" } : {})}>
                    {item.text}
                  </Text>
                }
                onChange={() => update.mutate({ toggle_items: [{ item: item.index, checked: !item.checked }] })}
              />
            ))}
          </Stack>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            const val = newItem.trim();
            if (!val || update.isPending) return;
            update.mutate({ add_items: [val] });
          }}
        >
          <TextInput
            size="xs"
            variant="filled"
            placeholder="Add checklist item..."
            value={newItem}
            onChange={(e) => setNewItem(e.currentTarget.value)}
            leftSection={<IconPlus size={13} stroke={2} />}
          />
        </form>
      </Stack>
    </Paper>
  );
}

function NoteEditorModal({ note, onClose }: { note: PersonalNoteView | "new"; onClose: () => void }) {
  const qc = useQueryClient();
  const isNew = note === "new";
  const [title, setTitle] = useState(isNew ? "" : note.title);
  const [body, setBody] = useState(isNew ? "" : note.body);
  const [pinned, setPinned] = useState(isNew ? true : note.pinned);
  const [rev, setRev] = useState(isNew ? 1 : note.revision);
  const [conflict, setConflict] = useState<PersonalNoteView | null>(null);

  const save = useMutation({
    mutationFn: () =>
      isNew
        ? api.addPersonalNote({ title: title.trim(), body, pinned })
        : api.editPersonalNote(note.id, { revision: rev, title: title.trim(), body, pinned }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["personal-notes"] });
      qc.invalidateQueries({ queryKey: ["context"] });
      notifications.show({ message: isNew ? "Personal list created" : "Personal list saved" });
      onClose();
    },
    onError: (err: Error) => {
      if (err instanceof ApiError && err.status === 409) {
        const latest = (err.body as { note?: PersonalNoteView } | undefined)?.note;
        if (latest) {
          setConflict(latest);
          return;
        }
      }
      notifications.show({ color: "danger", title: "Not saved", message: err.message });
    },
  });

  return (
    <ResponsiveDialog opened onClose={onClose} title={isNew ? "New personal list or note" : `Edit ${note.id}`}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (title.trim() && !save.isPending) save.mutate();
        }}
      >
        <Stack gap="sm">
          {conflict && (
            <Alert color="warning" title="Updated elsewhere">
              <Stack gap="xs">
                <Text size="xs">
                  This list was modified in another session. Load the latest version to avoid losing changes.
                </Text>
                <Button
                  size="compact-xs"
                  variant="light"
                  onClick={() => {
                    setTitle(conflict.title);
                    setBody(conflict.body);
                    setPinned(conflict.pinned);
                    setRev(conflict.revision);
                    setConflict(null);
                  }}
                >
                  Load latest version
                </Button>
              </Stack>
            </Alert>
          )}
          <TextInput
            label="Title"
            placeholder="e.g. Medicines to buy, Groceries, Doctor questions"
            value={title}
            onChange={(e) => setTitle(e.currentTarget.value)}
            maxLength={200}
            required
          />
          <Textarea
            label="Items or notes"
            description="Use '- [ ] item' for checkboxes, or plain text"
            placeholder={"- [ ] Paracetamol\n- [ ] Vitamin D"}
            autosize
            minRows={4}
            maxRows={12}
            value={body}
            onChange={(e) => setBody(e.currentTarget.value)}
            maxLength={8000}
          />
          <Switch
            label="Pin to top (also highlighted in MCP brief)"
            checked={pinned}
            onChange={(e) => setPinned(e.currentTarget.checked)}
          />
          <Group justify="flex-end" pt="xs">
            <Button variant="default" size="xs" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="xs" loading={save.isPending} disabled={!title.trim()}>
              Save
            </Button>
          </Group>
        </Stack>
      </form>
    </ResponsiveDialog>
  );
}

export function PersonalNotesSection({ notes }: { notes: PersonalNoteView[] }) {
  const [editing, setEditing] = useState<PersonalNoteView | "new" | null>(null);

  return (
    <Stack gap="xs">
      <Group justify="space-between" align="center" wrap="wrap" gap="xs">
        <SectionHeader
          title="Lists & reference notes"
          count={notes.length}
          subtitle="Ongoing lists and reminders (never inflate task counts)"
        />
        <Button
          size="compact-xs"
          variant="light"
          leftSection={<IconPlus size={13} stroke={2} />}
          onClick={() => setEditing("new")}
        >
          New list
        </Button>
      </Group>
      {notes.length ? (
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
          {notes.map((n) => (
            <PersonalNoteCard key={n.id} note={n} onEdit={setEditing} />
          ))}
        </SimpleGrid>
      ) : (
        <EmptyState message="No personal lists yet. Add one here or ask your MCP agent to remember a list." />
      )}
      {editing && <NoteEditorModal note={editing} onClose={() => setEditing(null)} />}
    </Stack>
  );
}
