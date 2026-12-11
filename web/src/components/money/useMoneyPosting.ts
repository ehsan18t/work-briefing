import { useMutation } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { ApiError } from "../../api";
import { newOpId } from "../../format";

type Body = Record<string, unknown>;

// One mounted dialog = one draft. Keep a possibly committed request in memory, never browser storage.
export function useMoneyPosting<R>(options: {
  post: (body: Body) => Promise<R>;
  invalidate: () => void;
  onReceipt: (receipt: R) => void;
  onError: (error: Error) => void;
  onClose: (check: boolean) => void;
}) {
  const [key] = useState(newOpId);
  const [retained, setRetained] = useState<Body | null>(null);
  const active = useRef(true);
  const sending = useRef(false);

  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const mutation = useMutation({
    mutationFn: options.post,
    onSuccess: (receipt) => {
      options.invalidate();
      if (!active.current) return; // The user may have navigated away and opened another dialog.
      active.current = false;
      options.onReceipt(receipt);
      options.onClose(false);
    },
    onError: (error: Error, body) => {
      sending.current = false;
      if (!active.current) {
        options.invalidate();
        return;
      }
      // A later rejection says nothing about a previous attempt whose reply was lost.
      if (!(error instanceof ApiError && error.status >= 400 && error.status < 500)) setRetained(body);
      options.onError(error);
    },
  });

  return {
    pending: mutation.isPending,
    uncertain: retained !== null,
    locked: mutation.isPending || retained !== null,
    submit(body: Body) {
      if (!active.current || sending.current) return;
      sending.current = true; // Protect the interval before React disables the submit button.
      mutation.mutate(retained ?? { ...body, op_id: key });
    },
    close() {
      if (!active.current || sending.current) return;
      active.current = false;
      if (retained) options.invalidate();
      options.onClose(retained !== null);
    },
  };
}
