import { useQueryClient } from "@tanstack/react-query";

export function useInvalidateNotes() {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: ["brief"] });
    qc.invalidateQueries({ queryKey: ["personal-notes"] });
    qc.invalidateQueries({ queryKey: ["context"] });
  };
}
