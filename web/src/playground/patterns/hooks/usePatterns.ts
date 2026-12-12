import { useDisclosure } from "@mantine/hooks";
import { type ChangeEvent, useState } from "react";
import type { CollectionRow } from "../../../design-system/composites/collection/types/Collection";
import { useRecovery } from "../../hooks/useRecovery";
import type { PreviewState } from "../../types/PreviewState";
import { datasets } from "../constants/datasets";
import type { Dataset, Draft } from "../types/Dataset";

export function useDataset() {
  const [dataset, setDataset] = useState<Dataset>(datasets[0]);
  function change(event: ChangeEvent<HTMLSelectElement>) {
    const next = datasets.find(({ label }) => label === event.currentTarget.value);
    if (next) setDataset(next);
  }
  return { dataset, change };
}

export function usePatterns(dataset: Dataset, state: PreviewState) {
  const [additions, setAdditions] = useState<CollectionRow[]>([]);
  const [revision, setRevision] = useState(0);
  const [active, setActive] = useState<string>();
  const [feedback, setFeedback] = useState(state === "success" ? "Sample loaded." : "");
  const recovery = useRecovery(state === "empty" || state === "error");
  const [editing, editor] = useDisclosure();
  const [resetting, reset] = useDisclosure();
  const [inspecting, details] = useDisclosure();
  const rows = [...additions, ...dataset.rows];
  if (state === "long") {
    rows.unshift({
      id: "long",
      title: "Community workshops for design, research and engineering across regional teams",
      category: "International partnerships",
      quantity: 120,
    });
  }

  function inspect(id: string) {
    setActive(id);
    details.open();
  }
  function add(row: Draft) {
    setAdditions((current) => [{ ...row, id: `local-${current.length}` }, ...current]);
    setFeedback(`Added ${row.title}. Search by name if it is on another page.`);
    editor.close();
  }
  function restore() {
    setAdditions([]);
    setRevision((current) => current + 1);
    setFeedback("Sample restored.");
    reset.close();
  }
  return {
    rows,
    selected: rows.find(({ id }) => id === active),
    inspect,
    inspecting,
    details,
    add,
    editing,
    editor,
    resetting,
    reset,
    restore,
    ...recovery,
    feedback,
    readOnly: state === "readonly",
    disabled: state === "disabled",
    revision,
  };
}
