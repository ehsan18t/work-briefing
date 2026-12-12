import { useQueryClient } from "@tanstack/react-query";

export function useInvalidateMoney() {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: ["money"] });
    qc.invalidateQueries({ queryKey: ["brief"] });
    qc.invalidateQueries({ queryKey: ["tasks"] });
    qc.invalidateQueries({ queryKey: ["task"] });
  };
}
