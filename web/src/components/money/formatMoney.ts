import type { MoneyPlannedExpenseView, MoneySavingsGoalView } from "../../../../shared/types";

export function planLabel(plan: MoneyPlannedExpenseView, hidden: boolean): string {
  return hidden ? `Plan ${plan.id}` : plan.title;
}

export function goalLabel(goal: MoneySavingsGoalView | null, hidden: boolean): string {
  if (!goal) return "Goal";
  return hidden ? `Goal ${goal.id}` : goal.name;
}

export function fmtMoney(minor: number, currency = "BDT", hidden = false): string {
  if (hidden) return "••••";
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  const formatted = whole.toLocaleString("en-US");
  const numStr = frac === 0 ? formatted : `${formatted}.${String(frac).padStart(2, "0")}`;
  return `${sign}${numStr} ${currency}`;
}

/** Masks amounts and percentages in Money text, not arbitrary personal details. */
export function maskMoneyText(text: string, currency: string, hidden: boolean): string {
  if (!hidden || !text) return text;
  const escaped = currency.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const activeSuffix = new RegExp(`~?[-−+]?~?\\d[\\d,.]*[kKmM]?\\s*${escaped}\\b`, "gi");
  const activePrefix = new RegExp(`\\b${escaped}\\s*~?[-−+]?~?\\d[\\d,.]*[kKmM]?`, "gi");
  // Known server templates repeat names outside the plan and goal lists.
  return text
    .replace(/^Planned expense: .+$/s, "Planned expense")
    .replace(/^Saved toward .+$/s, "Saved toward a goal")
    .replace(/^Savings goal '.+' is archived\.$/s, "This savings goal is archived.")
    .replace(/^You also have ".+" \(~.+\) planned for (\d{4}-\d{2})\.$/s, "You also have a planned expense for $1.")
    .replace(/[-−+]?\d+(?:[.,]\d+)*\s*%/g, "••%")
    .replace(activeSuffix, "••••")
    .replace(activePrefix, "••••")
    .replace(/~?[-−+]?~?\d[\d,.]*[kKmM]?\s*(?:tk|taka)\b/gi, "••••")
    .replace(/~?[-−+]?~?\d[\d,.]*[kKmM]?\s*[A-Z]{3}\b/g, "••••")
    .replace(/\b[A-Z]{3}\s*~?[-−+]?~?\d[\d,.]*[kKmM]?/g, "••••")
    .replace(/[৳$€£₹¥]\s*~?[-−+]?~?\d[\d,.]*[kKmM]?/g, "••••")
    .replace(/~[-−+]?\d[\d,.]*[kKmM]\b/g, "••••");
}
