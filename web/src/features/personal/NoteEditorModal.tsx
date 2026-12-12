import { Alert, Button, Group, Stack, Switch, Text, Textarea, TextInput } from "@mantine/core";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { useNoteEditor } from "./hooks/useNoteEditor";
import type { NoteEditorProps } from "./types/Personal";

export function NoteEditorModal(props: NoteEditorProps) {
  const { note, onClose } = props;
  const { form, conflict, loadLatest, submit, pending } = useNoteEditor(props);
  return (
    <ResponsiveDialog opened onClose={onClose} title={note === "new" ? "New personal list or note" : `Edit ${note.id}`}>
      <form onSubmit={submit}>
        <Stack gap="sm">
          {conflict && (
            <Alert color="warning" title="Updated elsewhere">
              <Stack gap="xs">
                <Text size="xs">
                  This list changed in another session. Loading the latest version will replace your unsaved edits.
                </Text>
                <Button type="button" variant="light" onClick={loadLatest}>
                  Load latest version
                </Button>
              </Stack>
            </Alert>
          )}
          <TextInput
            data-autofocus
            label="Title"
            placeholder="e.g. Medicines to buy, Groceries, Doctor questions"
            {...form.getInputProps("title")}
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
            {...form.getInputProps("body")}
            maxLength={8000}
          />
          <Switch
            label="Pin to top (also highlighted in MCP brief)"
            {...form.getInputProps("pinned", { type: "checkbox" })}
          />
          <Group justify="flex-end" pt="xs">
            <Button variant="default" type="button" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={pending} disabled={!form.values.title.trim()}>
              Save
            </Button>
          </Group>
        </Stack>
      </form>
    </ResponsiveDialog>
  );
}
