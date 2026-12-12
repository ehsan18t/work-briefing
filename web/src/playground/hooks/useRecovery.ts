import { useRef, useState } from "react";

// When retry replaces the focused button, move focus to the first useful control once.
export function useRecovery(initiallyUnavailable: boolean) {
  const [unavailable, setUnavailable] = useState(initiallyUnavailable);
  const restoring = useRef(false);

  function recover() {
    restoring.current = true;
    setUnavailable(false);
  }

  function focusRestored(control: HTMLButtonElement | null) {
    if (control && restoring.current) {
      restoring.current = false;
      control.focus();
    }
  }

  return { unavailable, recover, focusRestored };
}
