import { type FormEvent, useState } from "react";
import { moveConnection, validLabel } from "../editorOptions";
import type { PresetEditorProps } from "../types/editors";
import { useSaveEditor } from "./useSaveEditor";

export function usePresetEditor({ connections, onSave }: PresetEditorProps) {
  const [name, setName] = useState("");
  const [order, setOrder] = useState<string[]>([]);
  const [announcement, setAnnouncement] = useState("");
  const save = useSaveEditor();
  const saved = connections.filter((c) => !c.deleted);
  const available = saved.filter((c) => !order.includes(c.id));
  const readyRoutes = order.filter((id) => {
    const c = saved.find((item) => item.id === id);
    return Boolean(c?.enabled && c.key_set);
  }).length;

  function add(id: string) {
    const chosen = available.find((c) => c.id === id);
    if (save.pending || !chosen || order.length >= 32) return;
    setOrder((current) => (current.includes(chosen.id) || current.length >= 32 ? current : [...current, chosen.id]));
    save.clear();
    setAnnouncement(`${chosen.name} added at position ${order.length + 1}.`);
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
        setAnnouncement("");
      },
      "Preset saved.",
      "Couldn't save the preset. Check your presets before retrying.",
    );
  }

  return {
    name,
    setName,
    order,
    saved,
    available,
    readyRoutes,
    missing,
    save,
    add,
    move,
    remove,
    announcement,
    submit,
  };
}
