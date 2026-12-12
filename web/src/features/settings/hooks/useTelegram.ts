import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../api";

export function useTelegram() {
  const qc = useQueryClient();
  const tg = useQuery({ queryKey: ["telegram"], queryFn: api.telegram });

  const genCode = useMutation({
    mutationFn: api.createTelegramLinkToken,
    gcTime: 0,
    onSuccess: () => {
      notifications.show({ color: "success", message: "One-time link code generated (valid for 15 minutes)." });
    },
    onError: (err: Error) =>
      notifications.show({ color: "danger", title: "Could not create link code", message: err.message }),
  });
  const test = useMutation({
    mutationFn: api.testTelegram,
    onSuccess: () => notifications.show({ color: "success", message: "Test message sent to Telegram." }),
    onError: (err: Error) => notifications.show({ color: "danger", title: "Send failed", message: err.message }),
  });
  const unlink = useMutation({
    mutationFn: api.disconnectTelegram,
    onSuccess: () => {
      genCode.reset();
      notifications.show({ message: "Telegram disconnected." });
      qc.invalidateQueries({ queryKey: ["telegram"] });
    },
    onError: (err: Error) => notifications.show({ color: "danger", title: "Failed", message: err.message }),
  });

  return { tg, conn: tg.data?.telegram, genCode, linkCode: genCode.data, test, unlink };
}
