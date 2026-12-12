import { useMutation } from "@tanstack/react-query";
import { api } from "../../../api";
import { useConnectionActions } from "./useConnectionActions";

export function useGoogleConnection() {
  const { onError, done } = useConnectionActions();
  return useMutation({ mutationFn: api.disconnectGoogle, onSuccess: done, onError });
}
