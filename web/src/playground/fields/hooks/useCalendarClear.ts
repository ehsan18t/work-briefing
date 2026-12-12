import { useRef } from "react";

export function useCalendarClear(label: string) {
  const ref = useRef<HTMLButtonElement>(null);
  function returnFocus() {
    ref.current?.focus();
  }
  return { ref, clearable: true, clearButtonProps: { "aria-label": label, onClickCapture: returnFocus } };
}
