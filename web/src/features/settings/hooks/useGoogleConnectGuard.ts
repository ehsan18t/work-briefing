import { useLayoutEffect } from "react";

// Connections stays mounted independently so loading settings never drops a one-time reveal or runner draft.
export function useGoogleConnectGuard(blocked: boolean, setBlocked: (blocked: boolean) => void) {
  useLayoutEffect(() => {
    if (!blocked) return;
    setBlocked(true);
    return () => setBlocked(false);
  }, [blocked, setBlocked]);
}
