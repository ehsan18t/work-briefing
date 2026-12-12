import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../../../api";

const PRIVACY_KEY = "wb:money_hidden";
const route = getRouteApi("/money");
export function shiftMonth(ym: string, delta: number): string {
  const [y, m] = ym.split("-").map(Number);
  const total = (y ?? 2026) * 12 + ((m ?? 1) - 1) + delta;
  return `${Math.floor(total / 12)}-${String((((total % 12) + 12) % 12) + 1).padStart(2, "0")}`;
}
export function useMoneyPage() {
  const navigate = useNavigate();
  const searchParams = route.useSearch();
  const tab = searchParams.tab ?? "overview";
  const month = searchParams.month;

  const setTab = (nextTab: string) =>
    navigate({
      to: "/money",
      search: (prev) => ({ ...prev, tab: nextTab }),
      replace: true,
      resetScroll: false,
    });
  const setMonth = (nextMonth: string) =>
    navigate({
      to: "/money",
      search: (prev) => ({ ...prev, month: nextMonth }),
      replace: true,
      resetScroll: false,
    });

  const [hidden, setHidden] = useState<boolean>(() => {
    try {
      return localStorage.getItem(PRIVACY_KEY) === "1";
    } catch {
      return false;
    }
  });
  const togglePrivacy = () => {
    setHidden((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(PRIVACY_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  };
  const summary = useQuery({
    queryKey: ["money", "summary", month ?? "current"],
    queryFn: () => api.moneySummary(month),
  });
  return { summary, tab, setTab, setMonth, hidden, togglePrivacy };
}
