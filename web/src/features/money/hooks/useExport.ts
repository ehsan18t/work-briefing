import { notifications } from "@mantine/notifications";
import { useState } from "react";
import { api } from "../../../api";
import { maskMoneyText } from "../../../components/money/MoneyModals";
import type { Filters, MoneyView } from "../types/money";
import { useMoneyConfirm } from "./useMoneyConfirm";

export function useExport({ data, hidden }: MoneyView, filters: Filters, tab: string) {
  const { confirm, confirmation } = useMoneyConfirm(data.currency, hidden);
  const [exporting, setExporting] = useState(false);
  const exportCsv = async () => {
    setExporting(true);
    try {
      const params = tab === "transactions" ? filters.params : { month: data.month };
      const csv = await api.moneyExportCsv(params);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `money-${params.month ?? "all"}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      notifications.show({
        color: "danger",
        title: "CSV export failed",
        message: err instanceof Error ? maskMoneyText(err.message, data.currency, hidden) : "Could not export.",
      });
    } finally {
      setExporting(false);
    }
  };
  function handleExportCsv() {
    if (!hidden) return exportCsv();
    confirm(
      "Export unmasked amounts?",
      "Export CSV",
      "Amounts are hidden on screen. The CSV file will include the actual amounts.",
      exportCsv,
    );
  }
  return { confirmation, exporting, handleExportCsv };
}
