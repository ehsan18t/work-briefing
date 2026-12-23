import { notifications } from "@mantine/notifications";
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
  async function write(send: () => Promise<unknown>, successMessage = "Change saved.") {
    if (pending.current) throw new Error("Another change is in progress.");
    pending.current = true;
    setBusy(true);
    setNotice("");
    try {
      await send();
      setAction(null);
      setNotice(successMessage);
      notifications.show({ color: "success", message: successMessage });
    } catch (error) {
      const msg =
        error instanceof ApiError && error.code === "stale_ai_settings"
          ? "Settings changed in another tab. Refreshing latest values."
          : "Could not confirm this change. Check the latest settings before retrying.";
      setNotice(msg);
      notifications.show({ color: "danger", title: "Not saved", message: msg, autoClose: 8_000 });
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
