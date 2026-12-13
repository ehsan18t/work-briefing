import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { RunView } from "../../../../../shared/types";
import { ACTIVE_RUN } from "../../../api";

const TERMINAL = ["succeeded", "partial", "failed", "needs_update", "cancelled"];
const RESULTS = ["runs", "brief", "me", "tasks", "task", "context"];
// Share observations across screens, retaining only the recent runs window.
const observations = new WeakMap<QueryClient, Map<string, "pending" | "done">>();

async function refreshResults(qc: QueryClient) {
  // An older initial or inactive fetch could otherwise overwrite the invalidation.
  await Promise.all(RESULTS.map((key) => qc.cancelQueries({ queryKey: [key] })));
  for (const key of RESULTS) void qc.invalidateQueries({ queryKey: [key] });
}

export function useRunCompletion(data: RunView | RunView[] | undefined, fetchedAfterMount: boolean) {
  const qc = useQueryClient();

  useEffect(() => {
    if (!data) return;
    const runs = Array.isArray(data) ? data : [data];
    let seen = observations.get(qc);
    if (!seen) {
      seen = new Map();
      observations.set(qc, seen);
    }

    // Consume finishes before admitting new IDs that might evict them.
    let finished = false;
    for (const { id, state } of runs) {
      if (seen.get(id) === "pending" && TERMINAL.includes(state)) {
        seen.set(id, "done");
        finished = true;
      }
    }
    if (fetchedAfterMount) {
      for (const { id, state } of runs) {
        if (!id || seen.has(id) || !ACTIVE_RUN.includes(state)) continue;
        seen.set(id, "pending");
        if (seen.size > 10) {
          const oldest = seen.keys().next();
          if (!oldest.done) seen.delete(oldest.value);
        }
      }
    }
    if (finished) void refreshResults(qc);
  }, [data, fetchedAfterMount, qc]);
}
