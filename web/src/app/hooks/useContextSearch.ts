import { useQuery } from "@tanstack/react-query";
import { api } from "../../api";

export function useContextSearch(query: string, onSelectTask: (id: string) => void) {
  const ctx = useQuery({
    queryKey: ["context", query],
    queryFn: () => api.context(query),
    enabled: Boolean(query.trim()),
  });
  return { ctx, openTask: (id: string) => () => onSelectTask(id) };
}
