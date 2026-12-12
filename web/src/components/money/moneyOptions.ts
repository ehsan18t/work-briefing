import type { MoneyAccountView, MoneyCategoryView } from "../../../../shared/types";

export function accountOptions(accounts: MoneyAccountView[]) {
  return accounts.filter((a) => !a.archived).map((a) => ({ value: a.id, label: `${a.name} (${a.type})` }));
}

export function categoryOptions(categories: MoneyCategoryView[], kind: "expense" | "income" = "expense") {
  return categories.filter((c) => !c.archived && c.kind === kind).map((c) => c.name);
}
