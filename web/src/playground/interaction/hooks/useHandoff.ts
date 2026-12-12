import { useDisclosure } from "@mantine/hooks";
import { useState } from "react";
import { useRecovery } from "../../hooks/useRecovery";
import type { PreviewState } from "../../types/PreviewState";
import { all, entries, suggested } from "../constants/entries";

export function useHandoff(state: PreviewState) {
  const [selection, setSelection] = useState(state === "empty" ? [] : suggested);
  const [format, setFormat] = useState("Brief");
  const [preview, modal] = useDisclosure();
  const { unavailable: failed, recover, focusRestored: focusDraft } = useRecovery(state === "error");
  const [saved, note] = useDisclosure(state === "success");
  const selected = entries.filter(({ id }) => selection.includes(id));
  const complete = selection.length === entries.length;
  const locked = state === "disabled" || state === "readonly";

  function choose(ids: string[]) {
    setSelection(ids);
    note.close();
  }
  function keep() {
    note.open();
    modal.close();
  }

  return {
    selection,
    selected,
    complete,
    locked,
    format,
    setFormat,
    choose,
    toggleAll: () => choose(complete ? [] : all),
    suggest: () => choose(suggested),
    references: () => choose(["links"]),
    clear: () => {
      choose([]);
      modal.close();
    },
    preview,
    modal,
    failed,
    recover,
    focusDraft,
    saved,
    keep,
  };
}
