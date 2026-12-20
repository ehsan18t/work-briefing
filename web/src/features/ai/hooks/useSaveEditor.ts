import { useRef, useState } from "react";

/** A synchronous latch also rejects rapid repeated keyboard submissions before React paints. */
export function useSaveEditor() {
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  function clear() {
    setNotice("");
    setError("");
  }
  async function submit(action: () => Promise<void>, success: string, failure: string) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    clear();
    try {
      await action();
      setNotice(success);
    } catch {
      // Upstream error text may include credential material.
      setError(failure);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return { pending, notice, error, clear, reject: setError, submit };
}
