import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../api";
import type { Secret } from "../types/secret";
import { useConnectionActions } from "./useConnectionActions";

export function useSecrets() {
  const { onError, done } = useConnectionActions();
  const [reveal, setReveal] = useState<Secret | null>(null);
  const [confirmation, setConfirmation] = useState<"revoke" | "disable" | null>(null);
  const jobKey = useMutation({
    gcTime: 0,
    mutationFn: () => api.rotateKey("job"),
    onSuccess: (d) => {
      setReveal({ title: "BRIEFING_JOB_KEY", value: d.key });
      done();
    },
    onError,
  });
  const botKey = useMutation({
    gcTime: 0,
    mutationFn: () => api.rotateKey("bot"),
    onSuccess: (d) => {
      setReveal({
        title: "Bot key",
        value: d.key,
      });
      done();
    },
    onError,
  });
  const disableBot = useMutation({
    gcTime: 0,
    mutationFn: api.disableBot,
    onSuccess: () => {
      notifications.show({ message: "Bot access is off." });
      done();
    },
    onError,
  });
  const dbToken = useMutation({
    gcTime: 0,
    mutationFn: (revokeOthers: boolean) => api.databaseToken(revokeOthers),
    onSuccess: (d, revokeOthers) => {
      setReveal({
        title: "TURSO_AUTH_TOKEN",
        value: d.token,
        url: d.url,
        expires: d.expires,
        revokeOthers,
      });
      done();
    },
    onError,
  });

  function confirm() {
    setConfirmation(null);
    if (confirmation === "revoke") dbToken.mutate(true);
    if (confirmation === "disable") disableBot.mutate();
  }
  function close() {
    setReveal(null);
    jobKey.reset();
    botKey.reset();
    dbToken.reset();
  }
  return { jobKey, botKey, disableBot, dbToken, reveal, close, confirmation, setConfirmation, confirm };
}
