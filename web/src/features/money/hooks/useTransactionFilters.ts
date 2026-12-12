import { useState } from "react";

export function useTransactionFilters(month: string | undefined, setTab: (tab: string) => void) {
  const [txQuery, setTxQuery] = useState("");
  const [txKind, setTxKind] = useState<string | null>(null);
  const [txAcc, setTxAcc] = useState<string | null>(null);
  const [txUnassignedOnly, setTxUnassignedOnly] = useState(false);
  const [txAllMonths, setTxAllMonths] = useState(false);
  function reset(unassigned: boolean) {
    setTxAcc(null);
    setTxKind(null);
    setTxQuery("");
    setTxUnassignedOnly(unassigned);
    setTxAllMonths(unassigned);
  }
  function showUnassigned() {
    reset(true);
    setTab("transactions");
  }
  const params = {
    month: txAllMonths ? undefined : month,
    q: txQuery,
    kind: txKind ?? undefined,
    account: txUnassignedOnly ? undefined : (txAcc ?? undefined),
    unassigned_only: txUnassignedOnly,
  };
  return {
    txQuery,
    setTxQuery,
    txKind,
    setTxKind,
    txAcc,
    setTxAcc,
    txUnassignedOnly,
    setTxUnassignedOnly,
    txAllMonths,
    setTxAllMonths,
    params,
    activeCount: [txQuery.trim(), txKind, params.account, txUnassignedOnly, txAllMonths].filter(Boolean).length,
    clearFilters: () => reset(false),
    showUnassigned,
  };
}
