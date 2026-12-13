import { useState } from "react";
import { useLatestRun } from "../../refresh/hooks/useLatestRun";

export function useRunHistory() {
  const { runs, refresh } = useLatestRun();
  const [debugOpen, setDebugOpen] = useState(false);
  const [backfill, changeDays] = useState("30");
  const backfillDays = Number(backfill);
  const validDays = /^\d+$/.test(backfill) && backfillDays >= 1 && backfillDays <= 90;

  function startDebug() {
    refresh.mutate({ debug: true });
    setDebugOpen(false);
  }

  function startBackfill() {
    if (!validDays) return;
    refresh.mutate({ backfillDays });
  }

  return {
    runs,
    refresh,
    debugOpen,
    setDebugOpen,
    backfill,
    startDebug,
    startBackfill,
    changeDays,
    validDays,
  };
}
