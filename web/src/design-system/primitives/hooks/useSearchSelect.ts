import { type KeyboardEvent, type SyntheticEvent, useRef } from "react";

// Select the saved label on entry so typing replaces it. Leave subsequent edits alone.
function selectLabel({ currentTarget }: SyntheticEvent<HTMLInputElement>) {
  if (!currentTarget.readOnly && currentTarget.getAttribute("aria-expanded") !== "true") currentTarget.select();
}

export function useSearchSelect(onClear?: () => void) {
  const ref = useRef<HTMLInputElement>(null);
  function cancel(event: KeyboardEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    if (event.key !== "Escape" || event.nativeEvent.isComposing || !input.hasAttribute("data-expanded")) return;
    // Mantine restores the committed label on blur. Keep keyboard focus in the field.
    input.blur();
    input.focus({ preventScroll: true });
  }

  function clear() {
    onClear?.();
    ref.current?.focus();
  }
  return { ref, onFocusCapture: selectLabel, onClick: selectLabel, onKeyDown: cancel, onClear: clear };
}
