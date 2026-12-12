import { useRef, useState } from "react";
import { ApiError } from "../../../api";
import { newOpId } from "../../../format";

// Only this open draft owns the key. Do not write private financial details to browser storage.

export function useMoneyIntent() {
  const last = useRef<{ signature: string; key: string } | null>(null);
  const [uncertain, setUncertain] = useState(false);
  return {
    uncertain,
    withKey(target: string, draft: Record<string, unknown>) {
      const signature = JSON.stringify([target, draft]);
      if (last.current?.signature !== signature) last.current = { signature, key: newOpId() };
      return { ...draft, op_id: last.current.key };
    },
    failed(error: Error) {
      setUncertain(!(error instanceof ApiError && error.status < 500));
    },
    reset() {
      last.current = null;
      setUncertain(false);
    },
  };
}
