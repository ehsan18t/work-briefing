import { useDisclosure } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { type ChangeEvent, type SubmitEvent, useState } from "react";
import { api } from "../../../api";
import type { PersonalNoteCardProps } from "../types/Personal";
import { useInvalidateNotes } from "./useInvalidateNotes";

export function usePersonalNoteCard({ note, onEdit }: PersonalNoteCardProps) {
  const invalidate = useInvalidateNotes();
  const [confirming, confirm] = useDisclosure();
  const [newItem, setNewItem] = useState("");
  const update = useMutation({
    mutationFn: (patch: Parameters<typeof api.editPersonalNote>[1]) => api.editPersonalNote(note.id, patch),
    onSuccess: (_data, vars) => {
      if (vars.add_items?.length) setNewItem((current) => (current.trim() === vars.add_items?.[0] ? "" : current));
    },
    onError: (err: Error) => notifications.show({ color: "danger", title: "Not saved", message: err.message }),
    onSettled: invalidate,
  });
  const remove = useMutation({
    mutationFn: () => api.deletePersonalNote(note.id),
    onSuccess: () => notifications.show({ message: "Personal note deleted" }),
    onError: (err: Error) => notifications.show({ color: "danger", title: "Not deleted", message: err.message }),
    onSettled: invalidate,
  });
  const pending = update.isPending || remove.isPending;
  function addItem(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault();
    const val = newItem.trim();
    if (val && !pending) update.mutate({ add_items: [val] });
  }
  function deleteNote() {
    confirm.close();
    remove.mutate();
  }
  return {
    pending,
    confirming,
    confirm,
    deleteNote,
    newItem,
    addItem,
    changeItem: (event: ChangeEvent<HTMLInputElement>) => setNewItem(event.currentTarget.value),
    edit: () => onEdit(note),
    togglePin: () => update.mutate({ pinned: !note.pinned }),
    toggleItem: (index: number) => (event: ChangeEvent<HTMLInputElement>) =>
      update.mutate({ revision: note.revision, toggle_items: [{ item: index, checked: event.currentTarget.checked }] }),
  };
}
