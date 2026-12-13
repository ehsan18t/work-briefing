import { useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import { useEffect } from "react";

export function useSettingsLeaveGuard(active: boolean) {
  const qc = useQueryClient();
  const blocker = useBlocker({
    disabled: !active,
    withResolver: true,
    shouldBlockFn: ({ current, next }) => current.routeId !== next.routeId,
    // Sign-out clears the cache before redirecting away from the app.
    enableBeforeUnload: () => qc.getQueryData(["me"]) !== undefined,
  });

  // Cancel an unresolved navigation if work-only mode or a session change unmounts the form.
  useEffect(() => blocker.reset, [blocker.reset]);
  return blocker;
}
