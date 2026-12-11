// Freeze only the accounting choices a later account rename, midnight or Settings edit could
// otherwise reinterpret. The MCP manifest does not keep the caller's full purchase/notes.
import type { MoneyAccountView, MoneyTxKind, Settings } from "../../shared/types.ts";
import { autoBudgetMonth, isValidIsoDate, isValidYearMonth, resolveAccountFromList } from "./money.ts";
import type { projectTransaction } from "./money_input.ts";

type Input = ReturnType<typeof projectTransaction>;
export type SlotContext =
  | { refusal: string }
  | { account_id: string | null; to_account_id: string | null; occurred_on: string; budget_month: string };

export function slotContext(
  input: Input,
  settings: Settings,
  accounts: MoneyAccountView[],
  today: string,
): SlotContext {
  const kind = String(input.kind ?? "")
    .trim()
    .toLowerCase() as MoneyTxKind;
  const day = typeof input.occurred_on === "string" && input.occurred_on.trim() ? input.occurred_on.trim() : today;
  if (!isValidIsoDate(day)) return { refusal: "occurred_on must be YYYY-MM-DD." };
  const month =
    (typeof input.budget_month === "string" && input.budget_month.trim()) ||
    autoBudgetMonth(kind, String(input.category ?? "").trim(), day, settings.money.early_salary_day);
  if (!isValidYearMonth(month)) return { refusal: "budget_month must be YYYY-MM." };
  const bound = { account_id: null, to_account_id: null, occurred_on: day, budget_month: month } as Exclude<
    SlotContext,
    { refusal: string }
  >;
  for (const [id, name] of [
    ["account_id", "account"],
    ["to_account_id", "to_account"],
  ] as const) {
    const dest = id === "to_account_id";
    if (dest && kind !== "transfer") continue;
    const ref = [input[id], input[name]].find((v) => typeof v === "string" && v.trim());
    if (!ref && !dest) continue; // Preserve deliberately unassigned expenses.
    const cash = !ref && dest ? accounts.filter((a) => !a.archived && a.type === "cash") : [];
    const acc = typeof ref === "string" ? resolveAccountFromList(accounts, ref) : cash.length === 1 ? cash[0] : null;
    if (!acc)
      return {
        refusal: ref
          ? "The specified account was missing, archived or ambiguous when this batch was received."
          : "Transfers require a destination account (to_account).",
      };
    bound[id] = acc.id;
  }
  return bound;
}

export function applySlotContext(input: Input, slot: Exclude<SlotContext, { refusal: string }>): Input {
  const bound = { ...input, ...slot };
  delete bound.account;
  delete bound.to_account;
  return bound;
}
