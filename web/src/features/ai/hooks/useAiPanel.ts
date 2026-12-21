import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { AiSettingsView } from "../../../../../shared/ai";
import { ApiError, api } from "../../../api";
import type { AiAction } from "../types/panel";

const key = (owner: string) => ["ai-settings", owner];

export function useAiOverview(owner: string) {
  return useQuery({ queryKey: key(owner), queryFn: api.aiSettings, enabled: !!owner, staleTime: 10_000, retry: false });
}
export function useAiPanel(owner: string) {
  const cache = useQueryClient();
  const [action, setAction] = useState<AiAction | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  async function refresh() {
    await cache.invalidateQueries({ queryKey: key(owner), exact: true });
  }
  // Never pass a credential-bearing payload to the query/mutation cache.
  async function write(send: () => Promise<unknown>) {
    if (pending.current) throw new Error("Another change is in progress.");
    pending.current = true;
    setBusy(true);
    setNotice("");
    try {
      await send();
      setAction(null);
      setNotice("Change saved. No provider was contacted.");
    } catch (error) {
      setAction(null);
      setNotice(
        error instanceof ApiError && error.code === "stale_ai_settings"
          ? "Settings changed. Review the latest configuration before trying again."
          : "Could not confirm this change. Check the latest configuration before retrying.",
      );
      throw new Error("Configuration change not confirmed.");
    } finally {
      try {
        await refresh();
      } finally {
        pending.current = false;
        setBusy(false);
      }
    }
  }
  function select(next: AiAction) {
    if (pending.current) return;
    setNotice("");
    setAction(next);
  }
  function remove(kind: "connection" | "preset", id: string, revision: number, view: AiSettingsView) {
    select({ type: "delete", kind, id, revision, view });
  }
  return {
    action,
    select,
    remove,
    close: () => {
      if (!pending.current) setAction(null);
    },
    notice,
    busy,
    write,
  };
}
