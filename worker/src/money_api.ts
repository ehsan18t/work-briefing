// /api/money/* REST router called from worker/src/api.ts after session authentication & CSRF check.

import type { Db } from "./db.ts";
import { body, HttpError, json } from "./http.ts";
import {
  addCategory,
  archiveAccount,
  assignTransactionAccounts,
  deleteTransaction,
  editTransaction,
  ensureDefaultCategories,
  listAccounts,
  logTransaction,
  reconcileAccount,
  saveAccount,
  searchTransactions,
  streamTransactionsCsv,
} from "./money.ts";
import { moneyDb, validMoneySettings } from "./money_currency.ts";
import { checkAffordability, getCashflowForecast, getMoneySummary, postLogSummary } from "./money_guard.ts";
import {
  cancelPlannedExpense,
  completePlannedExpense,
  contributeToSavingsGoal,
  deleteBill,
  listBills,
  listIous,
  listPlannedExpenses,
  listSavingsGoals,
  payBill,
  recordIou,
  rolloverPlannedExpenses,
  saveBill,
  savePlannedExpense,
  saveSavingsGoal,
  setBudget,
  setMonthlySavingsTarget,
  settleIou,
  snoozeBill,
} from "./money_plan.ts";
import { loadSettings } from "./tasks.ts";

const ACC_ID = /^\/api\/money\/accounts\/(ACC-\d{1,6})$/;
const ACC_RECONCILE = /^\/api\/money\/accounts\/(ACC-\d{1,6})\/reconcile$/;
const TX_ID = /^\/api\/money\/transactions\/(TX-\d{1,6})$/;
const BILL_ID = /^\/api\/money\/bills\/(BL-\d{1,6})$/;
const BILL_PAY = /^\/api\/money\/bills\/(BL-\d{1,6})\/pay$/;
const BILL_SNOOZE = /^\/api\/money\/bills\/(BL-\d{1,6})\/snooze$/;
const PE_ID = /^\/api\/money\/planned\/(PE-\d{1,6})$/;
const PE_PAY = /^\/api\/money\/planned\/(PE-\d{1,6})\/pay$/;
const IOU_SETTLE = /^\/api\/money\/ious\/(IOU-\d{1,6})\/settle$/;
const IOU_FORGIVE = /^\/api\/money\/ious\/(IOU-\d{1,6})\/forgive$/;
const GOAL_ID = /^\/api\/money\/goals\/(SG-\d{1,6})$/;
const GOAL_CONTRIBUTE = /^\/api\/money\/goals\/(SG-\d{1,6})\/contribute$/;

export async function handleMoneyApi(req: Request, ws: Db, url: URL): Promise<Response> {
  const path = url.pathname;
  const method = req.method;
  const loaded = await loadSettings(ws);
  const settings = loaded.settings;
  // CSV exposes original transaction rows, never an aggregate; categories have no units.
  if (path !== "/api/money/export.csv" && path !== "/api/money/categories") {
    validMoneySettings(loaded);
    ws = moneyDb(ws, settings, method !== "GET" && path !== "/api/money/affordability");
  }

  if (path === "/api/money/summary" && method === "GET") {
    const month = url.searchParams.get("month") ?? undefined;
    return json(await getMoneySummary(ws, settings, { month }));
  }
  if (path === "/api/money/forecast" && method === "GET") {
    const months = Math.trunc(Number(url.searchParams.get("months") ?? "3")) || 3;
    return json({ forecast: await getCashflowForecast(ws, settings, months) });
  }
  if (path === "/api/money/affordability" && method === "POST") {
    const b = await body<{ amount?: unknown; amount_minor?: unknown; month?: string; title?: string }>(req);
    return json(await checkAffordability(ws, settings, b));
  }
  if (path === "/api/money/export.csv" && method === "GET") {
    const csv = await streamTransactionsCsv(ws, {
      q: url.searchParams.get("q") ?? undefined,
      tag: url.searchParams.get("tag") ?? undefined,
      since: url.searchParams.get("since") ?? undefined,
      until: url.searchParams.get("until") ?? undefined,
      month: url.searchParams.get("month") ?? undefined,
      account: url.searchParams.get("account") ?? undefined,
      category: url.searchParams.get("category") ?? undefined,
      kind: url.searchParams.get("kind") ?? undefined,
      unassigned_only: url.searchParams.get("unassigned_only") === "true",
    });
    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="money-transactions.csv"',
        "Cache-Control": "no-store",
      },
    });
  }

  // Categories
  if (path === "/api/money/categories" && method === "GET") {
    return json({ categories: await ensureDefaultCategories(ws) });
  }
  if (path === "/api/money/categories" && method === "POST") {
    const b = await body<{ name: unknown; kind: unknown; color?: unknown }>(req);
    return json({ category: await addCategory(ws, b) }, 201);
  }

  // Accounts (Money locations)
  if (path === "/api/money/accounts" && method === "GET") {
    return json({ accounts: await listAccounts(ws, { includeArchived: url.searchParams.get("all") === "true" }) });
  }
  if (path === "/api/money/accounts" && method === "POST") {
    const b = await body<Parameters<typeof saveAccount>[2]>(req);
    return json({ account: await saveAccount(ws, settings, { ...b, id: undefined }, "web") }, 201);
  }
  const accM = ACC_ID.exec(path);
  if (accM?.[1]) {
    if (method === "PATCH") {
      const b = await body<Parameters<typeof saveAccount>[2]>(req);
      return json({ account: await saveAccount(ws, settings, { ...b, id: accM[1] }, "web") });
    }
    if (method === "DELETE") {
      return json({ account: await archiveAccount(ws, accM[1], true, "web") });
    }
  }
  const accRec = ACC_RECONCILE.exec(path);
  if (accRec?.[1] && method === "POST") {
    const b = await body<Parameters<typeof reconcileAccount>[3]>(req);
    return json(await reconcileAccount(ws, settings, accRec[1], b, "web"));
  }

  // Transactions
  if (path === "/api/money/transactions" && method === "GET") {
    return json(
      await searchTransactions(ws, {
        q: url.searchParams.get("q") ?? undefined,
        kind: url.searchParams.get("kind") ?? undefined,
        account: url.searchParams.get("account") ?? undefined,
        category: url.searchParams.get("category") ?? undefined,
        tag: url.searchParams.get("tag") ?? undefined,
        month: url.searchParams.get("month") ?? undefined,
        since: url.searchParams.get("since") ?? undefined,
        until: url.searchParams.get("until") ?? undefined,
        unassigned_only: url.searchParams.get("unassigned_only") === "true",
        limit: Math.trunc(Number(url.searchParams.get("limit") ?? "100")) || 100,
      }),
    );
  }
  if (path === "/api/money/transactions" && method === "POST") {
    const b = await body<unknown>(req);
    const res = await logTransaction(ws, settings, b, "web");
    const { transaction: tx } = res;
    return json({ ...res, ...(await postLogSummary(ws, settings, tx.kind === "expense" ? [tx.category] : [])) }, 201);
  }
  if (path === "/api/money/transactions/assign-accounts" && method === "POST") {
    const b = await body<{ assignments?: unknown }>(req);
    return json(await assignTransactionAccounts(ws, settings, b.assignments, "web"));
  }
  const txM = TX_ID.exec(path);
  if (txM?.[1]) {
    if (method === "PATCH") {
      const b = await body<Parameters<typeof editTransaction>[3]>(req);
      return json({ transaction: await editTransaction(ws, settings, txM[1], b, "web") });
    }
    if (method === "DELETE") {
      return json(await deleteTransaction(ws, txM[1], "web"));
    }
  }

  // Bills (soft & hard deadlines)
  if (path === "/api/money/bills" && method === "GET") {
    return json({ bills: await listBills(ws, settings, { includeInactive: url.searchParams.get("all") === "true" }) });
  }
  if (path === "/api/money/bills" && method === "POST") {
    const b = await body<Parameters<typeof saveBill>[2]>(req);
    return json({ bill: await saveBill(ws, settings, { ...b, id: undefined }, "web") }, 201);
  }
  const billM = BILL_ID.exec(path);
  if (billM?.[1]) {
    if (method === "PATCH") {
      const b = await body<Parameters<typeof saveBill>[2]>(req);
      return json({ bill: await saveBill(ws, settings, { ...b, id: billM[1] }, "web") });
    }
    if (method === "DELETE") {
      await deleteBill(ws, billM[1], "web");
      return json({ ok: true });
    }
  }
  const billPayM = BILL_PAY.exec(path);
  if (billPayM?.[1] && method === "POST") {
    const b = await body<Parameters<typeof payBill>[3]>(req);
    return json(await payBill(ws, settings, billPayM[1], b, "web"));
  }
  const billSnoozeM = BILL_SNOOZE.exec(path);
  if (billSnoozeM?.[1] && method === "POST") {
    const b = await body<{ days?: unknown }>(req);
    if (b.days !== undefined && typeof b.days !== "number") {
      throw new HttpError(422, "invalid", "days must be a whole number between 1 and 30.");
    }
    const days = b.days === undefined ? 2 : b.days;
    const { bill } = await snoozeBill(ws, settings, billSnoozeM[1], days, "web");
    return json({ bill });
  }

  // Planned expenses
  if (path === "/api/money/planned" && method === "GET") {
    return json({
      planned: await listPlannedExpenses(ws, {
        month: url.searchParams.get("month") ?? undefined,
        includeClosed: url.searchParams.get("all") === "true",
      }),
    });
  }
  if (path === "/api/money/planned" && method === "POST") {
    const b = await body<Parameters<typeof savePlannedExpense>[2]>(req);
    return json(await savePlannedExpense(ws, settings, { ...b, id: undefined }, "web"), 201);
  }
  if (path === "/api/money/planned/rollover" && method === "POST") {
    const b = await body<{ ids?: unknown; to_month?: unknown }>(req);
    return json(await rolloverPlannedExpenses(ws, settings, b, "web"));
  }
  const peM = PE_ID.exec(path);
  if (peM?.[1]) {
    if (method === "PATCH") {
      const b = await body<Parameters<typeof savePlannedExpense>[2]>(req);
      return json(await savePlannedExpense(ws, settings, { ...b, id: peM[1] }, "web"));
    }
    if (method === "DELETE") {
      return json({
        planned: await cancelPlannedExpense(ws, peM[1], "web", settings.user.timezone || "UTC"),
      });
    }
  }
  const pePayM = PE_PAY.exec(path);
  if (pePayM?.[1] && method === "POST") {
    const b = await body<Parameters<typeof completePlannedExpense>[3]>(req);
    return json(await completePlannedExpense(ws, settings, pePayM[1], b, "web"));
  }

  // IOUs (People ledger)
  if (path === "/api/money/ious" && method === "GET") {
    return json(
      await listIous(ws, {
        person: url.searchParams.get("person") ?? undefined,
        includeSettled: url.searchParams.get("all") === "true",
      }),
    );
  }
  if (path === "/api/money/ious" && method === "POST") {
    const b = await body<Parameters<typeof recordIou>[2]>(req);
    return json(await recordIou(ws, settings, b, "web"), 201);
  }
  const iouSettleM = IOU_SETTLE.exec(path);
  if (iouSettleM?.[1] && method === "POST") {
    const b = await body<Parameters<typeof settleIou>[3]>(req);
    return json(await settleIou(ws, settings, iouSettleM[1], b, "web"));
  }
  const iouForgiveM = IOU_FORGIVE.exec(path);
  if (iouForgiveM?.[1] && method === "POST") {
    return json(await settleIou(ws, settings, iouForgiveM[1], { forgive: true }, "web"));
  }

  // Savings Goals & Monthly Savings Target
  if (path === "/api/money/goals" && method === "GET") {
    return json({
      goals: await listSavingsGoals(ws, settings, { includeArchived: url.searchParams.get("all") === "true" }),
    });
  }
  if (path === "/api/money/goals" && method === "POST") {
    const b = await body<Parameters<typeof saveSavingsGoal>[2]>(req);
    return json({ goal: await saveSavingsGoal(ws, settings, { ...b, id: undefined }, "web") }, 201);
  }
  const goalM = GOAL_ID.exec(path);
  if (goalM?.[1] && method === "PATCH") {
    const b = await body<Parameters<typeof saveSavingsGoal>[2]>(req);
    return json({ goal: await saveSavingsGoal(ws, settings, { ...b, id: goalM[1] }, "web") });
  }
  const goalContribM = GOAL_CONTRIBUTE.exec(path);
  if (goalContribM?.[1] && method === "POST") {
    const b = await body<Parameters<typeof contributeToSavingsGoal>[3]>(req);
    return json(await contributeToSavingsGoal(ws, settings, goalContribM[1], b, "web"));
  }
  if (path === "/api/money/monthly-target" && method === "PUT") {
    const b = await body<{ month?: unknown; target?: unknown; target_minor?: unknown; notes?: unknown }>(req);
    return json(await setMonthlySavingsTarget(ws, settings, b, "web"));
  }

  // Budgets
  if (path === "/api/money/budgets" && method === "PUT") {
    const b = await body<{ category: unknown; limit?: unknown; limit_minor?: unknown; month?: unknown }>(req);
    return json(await setBudget(ws, settings, b, "web"));
  }

  throw new HttpError(404, "not_found", "Not found.");
}
