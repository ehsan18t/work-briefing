import { QueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError } from "../../api";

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
  const [client] = useState(createQueryClient);
  return client;
}
