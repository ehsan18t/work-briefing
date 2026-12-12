import { useFocusReturn } from "@mantine/hooks";
import { useState } from "react";
import type { MoneyDialog } from "../types/money";
export function useMoneyDialogs(setTab: (tab: string) => void) {
  const [active, open] = useState<MoneyDialog | null>(null);
  // Conditionally mounted dialogs unmount before Mantine can restore focus.
  useFocusReturn({ opened: active !== null });
  const close = () => open(null);
  function closeAndCheck(checkLedger?: boolean) {
    close();
    if (checkLedger) setTab("transactions");
  }
  return { open, active, close, closeAndCheck };
}
