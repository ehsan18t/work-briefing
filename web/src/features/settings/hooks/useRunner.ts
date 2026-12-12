import { notifications } from "@mantine/notifications";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../api";
import { useConnectionActions } from "./useConnectionActions";

export function useRunner(connected: string) {
  const { onError, done } = useConnectionActions();
  const [draft, setRepo] = useState<string | null>(null);
  const repo = draft ?? connected;
  const [token, setToken] = useState("");
  const saveRunner = useMutation({
    mutationFn: () => api.saveRunner(repo, token),
    onSuccess: () => {
      setToken("");
      notifications.show({ color: "success", message: "Runner repository connected." });
      done();
    },
    onError,
  });
  const removeRunner = useMutation({ mutationFn: api.removeRunner, onSuccess: done, onError });

  return { repo, setRepo, token, setToken, saveRunner, removeRunner };
}
