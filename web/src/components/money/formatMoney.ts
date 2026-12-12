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

/** Masks currency amounts in prose/notes/toasts without corrupting dates/counts like "1 day" or "15 Jan". */

export function maskMoneyText(text: string, currency: string, hidden: boolean): string {
  if (!hidden || !text) return text;
  const escaped = currency.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const activeSuffix = new RegExp(`~?[-−+]?~?\\d[\\d,.]*[kKmM]?\\s*${escaped}\\b`, "gi");
  const activePrefix = new RegExp(`\\b${escaped}\\s*~?[-−+]?~?\\d[\\d,.]*[kKmM]?`, "gi");
  return text
    .replace(activeSuffix, "••••")
    .replace(activePrefix, "••••")
    .replace(/~?[-−+]?~?\d[\d,.]*[kKmM]?\s*(?:tk|taka)\b/gi, "••••")
    .replace(/~?[-−+]?~?\d[\d,.]*[kKmM]?\s*[A-Z]{3}\b/g, "••••")
    .replace(/\b[A-Z]{3}\s*~?[-−+]?~?\d[\d,.]*[kKmM]?/g, "••••")
    .replace(/[৳$€£₹¥]\s*~?[-−+]?~?\d[\d,.]*[kKmM]?/g, "••••")
    .replace(/~[-−+]?\d[\d,.]*[kKmM]\b/g, "••••");
}
