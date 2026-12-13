import { type UseMutationOptions, useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";

function rowId(value: unknown) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "id" in value && typeof value.id === "string") return value.id;
}

export function usePendingMoneyRows<Result, Row extends string | { id: string }>(
  action: "snoozeBill" | "toggleBill" | "deleteBill" | "cancelPlan" | "undoTransaction" | "assignAccount",
  options: UseMutationOptions<Result, Error, Row>,
) {
  const client = useQueryClient();
  const filters = { mutationKey: ["money", action], exact: true };
  const mutation = useMutation({ ...options, mutationKey: filters.mutationKey });
  const ids = useMutationState({
    filters: { ...filters, status: "pending" },
    select: (mutation) => rowId(mutation.state.variables),
  });
  function mutate(row: Row) {
    // A second event can arrive before the pending state renders.
    const id = rowId(row);
    if (!client.isMutating({ ...filters, predicate: (m) => rowId(m.state.variables) === id })) mutation.mutate(row);
  }
  return { pending: new Set(ids), mutate };
}
