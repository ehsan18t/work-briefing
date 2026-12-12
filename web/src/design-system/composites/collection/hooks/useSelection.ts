import { type ChangeEvent, useState } from "react";
import type { CollectionRow } from "../types/Collection";

export function useSelection(rows: readonly CollectionRow[], visible: CollectionRow[]) {
  const [selected, setSelected] = useState(new Set<string>());
  const count = rows.filter((row) => selected.has(row.id)).length;
  const pageCount = visible.filter((row) => selected.has(row.id)).length;
  const all = pageCount > 0 && pageCount === visible.length;

  function toggle(event: ChangeEvent<HTMLInputElement>) {
    const { value, checked } = event.currentTarget;
    const next = new Set(selected);
    if (checked) next.add(value);
    else next.delete(value);
    setSelected(next);
  }
  function togglePage() {
    const next = new Set(selected);
    for (const row of visible) {
      if (all) next.delete(row.id);
      else next.add(row.id);
    }
    setSelected(next);
  }
  return {
    selected,
    count,
    all,
    mixed: !all && pageCount > 0,
    toggle,
    togglePage,
    clear: () => setSelected(new Set()),
  };
}
