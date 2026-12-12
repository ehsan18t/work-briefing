import { useState } from "react";
import { useLatestRun } from "../../refresh/hooks/useLatestRun";

export function useRunHistory() {
  const { runs, refresh } = useLatestRun();
  const [debugOpen, setDebugOpen] = useState(false);
  const [backfill, setBackfill] = useState(30);

  function startDebug() {
    refresh.mutate({ debug: true });
    setDebugOpen(false);
  }
  return {
    runs,
    refresh,
    debugOpen,
    setDebugOpen,
    backfill,
    startDebug,
    startBackfill: () => refresh.mutate({ backfillDays: backfill }),
    changeDays: (v: string | number) => setBackfill(typeof v === "number" ? v : 30),
  };
}
