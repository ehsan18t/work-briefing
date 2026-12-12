import { useForm } from "@mantine/form";
import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, api } from "../../../api";
import type { NoteDraft, NoteEditorProps } from "../types/Personal";
import { useInvalidateNotes } from "./useInvalidateNotes";

function latestDraft(value: unknown): NoteDraft | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("title" in value && typeof value.title === "string") ||
    !("body" in value && typeof value.body === "string") ||
    !("pinned" in value && typeof value.pinned === "boolean") ||
    !("revision" in value && typeof value.revision === "number")
  )
    return null;
  const { title, body, pinned, revision } = value;
  return { title, body, pinned, revision };
}

export function useNoteEditor({ note, onClose }: NoteEditorProps) {
  const invalidate = useInvalidateNotes();
  const [conflict, setConflict] = useState<NoteDraft | null>(null);
  const form = useForm<NoteDraft>({
    initialValues:
      note === "new"
        ? { title: "", body: "", pinned: true, revision: 1 }
        : { title: note.title, body: note.body, pinned: note.pinned, revision: note.revision },
  });
  const save = useMutation({
    mutationFn: ({ title, body, pinned, revision }: NoteDraft) =>
      note === "new"
        ? api.addPersonalNote({ title: title.trim(), body, pinned })
        : api.editPersonalNote(note.id, { revision, title: title.trim(), body, pinned }),
    onSuccess: () => {
      invalidate();
      notifications.show({ message: note === "new" ? "Personal list created" : "Personal list saved" });
    },
    onError: (err: Error) => {
      const latest = err instanceof ApiError && err.status === 409 ? latestDraft(err.body.note) : null;
      if (latest) {
        setConflict(latest);
        return;
      }
      notifications.show({ color: "danger", title: "Not saved", message: err.message });
    },
  });
  function loadLatest() {
    if (!conflict) return;
    form.setValues(conflict);
    setConflict(null);
  }
  const submit = form.onSubmit((values) => {
    if (values.title.trim() && !save.isPending) save.mutate(values, { onSuccess: onClose });
  });
  return { form, conflict, loadLatest, submit, pending: save.isPending };
}
