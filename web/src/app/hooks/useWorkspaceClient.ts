import { QueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { ApiError, watchAccount } from "../../api";

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
      },
    },
  });

export function useWorkspaceClient() {
  const [queryClient] = useState(createQueryClient);
  const [signedOut, setSignedOut] = useState(false);
  useLayoutEffect(
    () =>
      watchAccount(() => {
        // Release unload guards and unmount drafts and portals before a forced reload.
        queryClient.clear();
        flushSync(() => setSignedOut(true));
      }),
    [queryClient],
  );
  return { queryClient, signedOut };
}
