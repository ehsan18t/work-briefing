import { useState } from "react";
import type { NoteEditorProps } from "../types/Personal";

export function usePersonalNotes() {
  const [editing, setEditing] = useState<NoteEditorProps["note"] | null>(null);
  return { editing, edit: setEditing, create: () => setEditing("new"), close: () => setEditing(null) };
}
