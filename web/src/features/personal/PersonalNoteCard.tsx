import { ActionIcon, Badge, Group, Paper, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { IconEdit, IconPin, IconPinFilled, IconPlus, IconTrash } from "@tabler/icons-react";
import { parseChecklist } from "../../../../shared/checklist";
import { ConfirmDialog } from "../../design-system/composites/dialogs/ConfirmDialog";
import { CompletionCheckbox } from "../../design-system/primitives/CompletionCheckbox";
import { usePersonalNoteCard } from "./hooks/usePersonalNoteCard";
import type { PersonalNoteCardProps } from "./types/Personal";

export function PersonalNoteCard(props: PersonalNoteCardProps) {
  const { note } = props;
  const { pending, confirming, confirm, deleteNote, newItem, addItem, changeItem, edit, togglePin, toggleItem } =
    usePersonalNoteCard(props);
  const checklist = parseChecklist(note.body);
  const plainLines = note.body.split(/\r?\n/).filter((l) => l.trim() && !/^\s*[-*]\s+\[[ xX]\]\s+/.test(l));

  return (
    <Paper p="sm" radius="md" withBorder className="tw:bg-surface tw:border-rule tw:wrap-anywhere">
      <Stack gap="xs">
        <Group justify="space-between" align="flex-start" wrap="nowrap" gap="xs">
          <Group gap={6} wrap="wrap" className="tw:min-w-0 tw:flex-1">
            <Text fw={600} size="sm" lh={1.35}>
              {note.title}
            </Text>
            {note.checklist.total > 0 && (
              <Badge
                size="xs"
                variant="light"
                color={note.checklist.done === note.checklist.total ? "success" : "accent"}
                className="tw:tabular-nums"
              >
                {note.checklist.done}/{note.checklist.total}
              </Badge>
            )}
          </Group>
          <Group gap={2} wrap="nowrap">
            <Tooltip label={note.pinned ? "Unpin" : "Pin to top"}>
              <ActionIcon
                disabled={pending}
                variant="subtle"
                color={note.pinned ? "accent" : "neutral"}
                aria-label={note.pinned ? "Unpin" : "Pin"}
                onClick={togglePin}
              >
                {note.pinned ? <IconPinFilled size={15} /> : <IconPin size={15} stroke={1.8} />}
              </ActionIcon>
            </Tooltip>
            <Tooltip label="Edit note">
              <ActionIcon disabled={pending} variant="subtle" color="neutral" aria-label="Edit note" onClick={edit}>
                <IconEdit size={15} stroke={1.8} />
              </ActionIcon>
            </Tooltip>
            <Tooltip label="Delete">
              <ActionIcon
                disabled={pending}
                variant="subtle"
                color="danger"
                aria-label="Delete note"
                onClick={confirm.open}
              >
                <IconTrash size={15} stroke={1.8} />
              </ActionIcon>
            </Tooltip>
          </Group>
        </Group>

        {plainLines.length > 0 && (
          <Text size="xs" c="dimmed" className="tw:whitespace-pre-wrap" lh={1.5}>
            {plainLines.join("\n")}
          </Text>
        )}

        {checklist.length > 0 && (
          <Stack gap={5}>
            {checklist.map((item) => (
              <CompletionCheckbox
                key={`${item.index}-${item.text}`}
                checked={item.checked}
                disabled={pending}
                label={
                  <Text size="xs" {...(item.checked ? { td: "line-through", c: "dimmed" } : {})}>
                    {item.text}
                  </Text>
                }
                onChange={toggleItem(item.index)}
              />
            ))}
          </Stack>
        )}

        <form onSubmit={addItem}>
          <TextInput
            aria-label="Add checklist item"
            placeholder="Add checklist item"
            value={newItem}
            onChange={changeItem}
            rightSection={
              <ActionIcon aria-label="Add item" type="submit" variant="subtle" disabled={pending || !newItem.trim()}>
                <IconPlus size={16} />
              </ActionIcon>
            }
          />
        </form>
        <ConfirmDialog
          opened={confirming}
          onClose={confirm.close}
          onConfirm={deleteNote}
          title="Delete note?"
          confirmLabel="Delete"
        >
          Delete “{note.title}” and all its checklist items?
        </ConfirmDialog>
      </Stack>
    </Paper>
  );
}
