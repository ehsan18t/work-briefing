import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../api";

/** Options listed live from Google with the user's grant, loaded on demand. */
export function useGoogleOptions(kind: string) {
  const [q, setQ] = useState("");
  const query = useQuery({
    queryKey: ["google-options", kind, q],
    queryFn: () => api.googleOptions(kind, q),
    enabled: false,
    retry: false,
  });
  return { data: query.data, error: query.error, isFetching: query.isFetching, q, setQ, load: () => query.refetch() };
}
