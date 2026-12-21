import { type FormEvent, useRef, useState } from "react";
import { moveConnection, validLabel } from "../editorOptions";
import type { PresetEditorProps } from "../types/editors";
import { useSaveEditor } from "./useSaveEditor";

export function usePresetEditor({ connections, onSave }: PresetEditorProps) {
  const [name, setName] = useState("");
  const [order, setOrder] = useState<string[]>([]);
  const [candidate, setCandidate] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const picker = useRef<HTMLSelectElement>(null);
  const save = useSaveEditor();
  const saved = connections.filter((c) => !c.deleted);
  const available = saved.filter((c) => !order.includes(c.id));
  const selection = available.find((c) => c.id === candidate);
  function add() {
    if (save.pending || !selection || order.length >= 32) return;
    setOrder((current) =>
      current.includes(selection.id) || current.length >= 32 ? current : [...current, selection.id],
    );
    setCandidate("");
    save.clear();
    setAnnouncement(`${selection.name} added at position ${order.length + 1}.`);
    picker.current?.focus();
  }
  function move(id: string, delta: -1 | 1) {
    const index = order.indexOf(id);
    const next = index + delta;
    if (save.pending || index < 0 || next < 0 || next >= order.length) return;
    save.clear();
    setOrder((current) => moveConnection(current, id, delta));
    setAnnouncement(
      `${saved.find((c) => c.id === id)?.name ?? "Unavailable connection"} moved to position ${next + 1} of ${order.length}.`,
    );
  }
  function remove(id: string) {
    if (save.pending || !order.includes(id)) return;
    save.clear();
    setOrder((current) => current.filter((item) => item !== id));
    setAnnouncement(`${saved.find((c) => c.id === id)?.name ?? "Unavailable connection"} removed from the order.`);
    picker.current?.focus();
  }
  const missing = order.some((id) => !saved.some((c) => c.id === id));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (save.pending) return;
    save.clear();
    if (!validLabel(name)) {
      save.reject("Enter a preset name (up to 80 characters).");
      return;
    }
    if (missing) {
      save.reject("A selected connection is no longer available. Remove it before saving.");
      return;
    }
    void save.submit(
      async () => {
        await onSave({ name: name.trim(), connection_ids: [...order] });
        setName("");
        setOrder([]);
        setCandidate("");
        setAnnouncement("");
      },
      "Preset saved. It was not assigned to any task.",
      "Couldn't confirm the save. Check your presets before retrying.",
    );
  }
  return {
    name,
    setName,
    order,
    candidate,
    setCandidate,
    selection,
    picker,
    saved,
    available,
    missing,
    save,
    add,
    move,
    remove,
    announcement,
    submit,
  };
}
