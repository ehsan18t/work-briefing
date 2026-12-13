import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type { RunView } from "../../../../../shared/types";
import { ACTIVE_RUN } from "../../../api";

const TERMINAL = ["succeeded", "partial", "failed", "needs_update", "cancelled"];
// The list and detail can both observe the same finish, even across navigation.
const lastCompletion = new WeakMap<QueryClient, string>();

export function useRunCompletion(run: RunView | null | undefined) {
  const qc = useQueryClient();
  const activeId = useRef<string | undefined>(undefined);
  const id = run?.id;
  const state = run?.state;

  useEffect(() => {
    if (activeId.current !== id) activeId.current = undefined;
    if (!id || !state) return;
    if (ACTIVE_RUN.includes(state)) {
      activeId.current = id;
      return;
    }
    if (!activeId.current || !TERMINAL.includes(state)) return;
    activeId.current = undefined;
    if (lastCompletion.get(qc) === id) return;
    lastCompletion.set(qc, id);
    for (const key of ["runs", "brief", "me", "tasks", "task", "context"]) {
      qc.invalidateQueries({ queryKey: [key] });
    }
  }, [id, state, qc]);
}
