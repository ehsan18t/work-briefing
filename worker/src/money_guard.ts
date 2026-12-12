// Deterministic Financial Guardrails, Burn-Rate Runway, Explainable Spend Drivers,
// Affordability Check ("Can I afford X?"), Cashflow Forecast, and One-Line Post-Log Pulse.
// Batched into ONE single Turso HTTP pipeline call per summary so Cloudflare Workers never hits its 50-subrequest cap.

import type {
  MoneyAffordabilityResult,
  MoneyBillView,
  MoneyBudgetStatus,
  MoneyForecastMonth,
  MoneyGuardrails,
  MoneySpendDriver,
  MoneySummary,
  Settings,
} from "../../shared/types.ts";
import { type Db, num, str } from "./db.ts";
import {
  accountListStatement,
  accountView,
  addMonths,
  advanceDateByCycle,
  computeLocations,
  daysInMonth,
  ensureDefaultCategories,
  formatMinor,
  isValidYearMonth,
  LIQUID_ACCOUNT_TYPES,
  monthOf,
  parseMinor,
  SAVINGS_ACCOUNT_TYPES,
  todayInTz,
  txView,
} from "./money.ts";
import { checkTargetUnits, moneyDb } from "./money_currency.ts";
import { billView, buildGoalsFromRows, buildIousFromRows, plannedView } from "./money_plan.ts";
import { addCalendarDays } from "./reminders.ts";

/** Categories representing debt/lending cashflow rather than personal consumption spend. */
const NON_CONSUMPTION_CATEGORIES = new Set([
  "lending",
  "borrowing",
  "debt repayment",
  "reconciliation",
  "transfer",
  "savings",
]);

/** next_due_date is the first unpaid occurrence, including any arrears. */
function* unpaidBillDates(bill: MoneyBillView, through: string): Generator<string> {
  if (bill.status !== "active" && bill.status !== "trial") return;
  let due = bill.next_due_date;
  // Strict calendar progress bounds the walk by the inclusive date range, not a fixed count.
  while (due <= through) {
    yield due;
    if (due === through) return;
    // Month arithmetic can omit the leading zero of a three-digit year.
    const next = advanceDateByCycle(due, bill.cycle, bill.due_day).padStart(10, "0");
    if (next.length !== 10 || next <= due) return;
    due = next;
  }
}

/**
 * Loads the complete financial snapshot in ONE Turso HTTP subrequest (plus one seed transaction for missing defaults).
 */
export async function getMoneySummary(
  ws: Db,
  settings: Settings,
  opts?: { month?: string | undefined },
): Promise<MoneySummary> {
  ws = moneyDb(ws, settings);
  const tz = settings.user.timezone || "UTC";
  const today = todayInTz(tz);
  const month = opts?.month && isValidYearMonth(opts.month) ? opts.month : monthOf(today);
  const prevMonth = addMonths(month, -1);
  const nextMonth = addMonths(month, 1);
  const currency = (settings.money?.currency || "BDT").toUpperCase();

  const [
    catRows = [],
    accRows = [],
    billRows = [],
    plannedRows = [],
    iouRows = [],
    goalRows = [],
    goalContribRows = [],
    monthlyTargetRows = [],
    unassignedRows = [],
    monthTxRows = [],
    prevExpenseRows = [],
    earlySalaryRows = [],
    earmarkLiquidRows = [],
    savedMonthRows = [],
    savedTxIdRows = [],
    budgetRows = [],
    recentTxRows = [],
  ] = await ws.many([
    { sql: "SELECT * FROM money_categories ORDER BY kind ASC, sort_order ASC, name ASC" },
    accountListStatement(true),
    {
      sql: `SELECT * FROM money_bills WHERE status IN ('active', 'trial', 'paused')
            ORDER BY CASE status WHEN 'active' THEN 1 WHEN 'trial' THEN 2 WHEN 'paused' THEN 3 ELSE 4 END, next_due_date ASC`,
    },
    {
      sql: `SELECT * FROM money_planned_expenses WHERE status IN ('planned', 'partial')
            ORDER BY CASE WHEN target_month IS NULL THEN 1 ELSE 0 END, target_month ASC,
                     CASE WHEN due_date IS NULL THEN 1 ELSE 0 END, due_date ASC, created_at DESC`,
    },
    {
      sql: `SELECT * FROM money_ious WHERE status IN ('open', 'partial')
            ORDER BY CASE status WHEN 'open' THEN 1 WHEN 'partial' THEN 2 ELSE 3 END, created_at DESC`,
    },
    {
      sql: `SELECT * FROM money_savings_goals WHERE status != 'archived'
            ORDER BY CASE status WHEN 'active' THEN 1 WHEN 'completed' THEN 2 ELSE 3 END, created_at ASC`,
    },
    {
      sql: `SELECT goal_id, month, SUM(amount_minor) AS total
            FROM money_savings_contributions WHERE deleted_at IS NULL
            GROUP BY goal_id, month`,
    },
    { sql: "SELECT * FROM money_monthly_targets WHERE month = ?", args: [month] },
    {
      sql: `SELECT kind, amount_minor FROM money_transactions
            WHERE deleted_at IS NULL AND account_id IS NULL AND kind IN ('expense', 'income', 'refund')`,
    },
    {
      sql: `SELECT id, kind, amount_minor, fee_minor, category, merchant, account_id, to_account_id, bill_id, planned_expense_id, iou_id, occurred_on, budget_month
            FROM money_transactions
            WHERE deleted_at IS NULL AND budget_month = ? AND kind IN ('expense', 'income', 'refund', 'transfer')`,
      args: [month],
    },
    {
      sql: `SELECT kind, amount_minor, fee_minor, category
            FROM money_transactions
            WHERE deleted_at IS NULL AND budget_month = ? AND kind IN ('expense', 'refund', 'transfer')`,
      args: [prevMonth],
    },
    // Ring-fence ANY recorded income assigned to a FUTURE budget_month (already included in liquid_minor / unassigned)
    {
      sql: `SELECT amount_minor, account_id, category FROM money_transactions
            WHERE deleted_at IS NULL AND kind = 'income' AND budget_month > ?`,
      args: [month],
    },
    {
      sql: `SELECT account_id, SUM(amount_minor) AS total FROM money_savings_contributions
            WHERE deleted_at IS NULL AND kind = 'earmark'
            GROUP BY account_id`,
    },
    {
      sql: `SELECT SUM(amount_minor) AS total FROM money_savings_contributions
            WHERE deleted_at IS NULL AND month = ?`,
      args: [month],
    },
    {
      sql: `SELECT tx_id FROM money_savings_contributions
            WHERE deleted_at IS NULL AND month = ? AND tx_id IS NOT NULL`,
      args: [month],
    },
    { sql: "SELECT * FROM money_budgets WHERE month = '*' OR month = ?", args: [month] },
    {
      sql: `SELECT * FROM money_transactions WHERE deleted_at IS NULL
            ORDER BY occurred_on DESC, created_at DESC, id DESC LIMIT 40`,
    },
  ]);

  checkTargetUnits(monthlyTargetRows, settings);
  const categories = await ensureDefaultCategories(ws, catRows);
  const allAccounts = accRows.map(accountView);
  const accounts = allAccounts.filter((a) => !a.archived);
  const accountNames = new Map(allAccounts.map((a) => [a.id, a.name]));

  const bills = billRows.map((r) => billView(r, accountNames, today));
  const allPlanned = plannedRows.map((r) => plannedView(r, accountNames));
  const { people } = buildIousFromRows(iouRows);
  const monthlyTarget = monthlyTargetRows[0]
    ? { target_minor: num(monthlyTargetRows[0].savings_target_minor), is_override: true }
    : { target_minor: settings.money?.default_monthly_savings_minor ?? 0, is_override: false };
  const goals = buildGoalsFromRows(goalRows, goalContribRows, accountNames, month, monthlyTarget.target_minor);

  const liquidIds = new Set(accounts.filter((a) => LIQUID_ACCOUNT_TYPES.has(a.type)).map((a) => a.id));
  const savingsAccIds = new Set(accounts.filter((a) => SAVINGS_ACCOUNT_TYPES.has(a.type)).map((a) => a.id));
  const creditCardIds = new Set(accounts.filter((a) => a.type === "credit_card").map((a) => a.id));

  // 1. Unassigned transactions (account_id IS NULL)
  let unassignedOutflow = 0;
  for (const r of unassignedRows) {
    const k = str(r.kind);
    const amt = num(r.amount_minor);
    if (k === "expense") unassignedOutflow += amt;
    else if (k === "income" || k === "refund") unassignedOutflow -= amt;
  }
  const unassignedCount = unassignedRows.length;

  // 2. Account locations & credit card debt
  const locations = computeLocations(accounts, unassignedOutflow, unassignedCount);
  const creditCardDebt = accounts
    .filter((a) => a.type === "credit_card")
    .reduce((s, a) => s + Math.max(0, -a.balance_minor), 0);

  // 3. Order-independent, case-insensitive month income & expense aggregation (clamp AFTER summing!)
  let monthIncome = 0;
  let signedMonthExpense = 0;
  let signedMonthDiscretionary = 0;
  const incomeBySourceMap = new Map<string, { display: string; amount: number; count: number }>();
  const expenseByCatMap = new Map<
    string,
    { display: string; amount: number; count: number; merchants: Map<string, number> }
  >();

  for (const r of monthTxRows) {
    const k = str(r.kind);
    const amt = num(r.amount_minor);
    const fee = num(r.fee_minor);
    const cat = str(r.category) || "Other";
    const catLow = cat.toLowerCase();
    const merch = str(r.merchant) || "Unspecified";

    if (k === "income") {
      if (NON_CONSUMPTION_CATEGORIES.has(catLow)) continue;
      monthIncome += amt;
      const cur = incomeBySourceMap.get(catLow) ?? { display: cat, amount: 0, count: 0 };
      cur.amount += amt;
      cur.count += 1;
      incomeBySourceMap.set(catLow, cur);
    } else if (k === "expense") {
      if (NON_CONSUMPTION_CATEGORIES.has(catLow)) continue;
      signedMonthExpense += amt;
      if (!r.bill_id && !r.planned_expense_id) signedMonthDiscretionary += amt;
      const cur = expenseByCatMap.get(catLow) ?? {
        display: cat,
        amount: 0,
        count: 0,
        merchants: new Map<string, number>(),
      };
      cur.amount += amt;
      cur.count += 1;
      cur.merchants.set(merch, (cur.merchants.get(merch) ?? 0) + amt);
      expenseByCatMap.set(catLow, cur);
    } else if (k === "refund") {
      if (NON_CONSUMPTION_CATEGORIES.has(catLow)) continue;
      signedMonthExpense -= amt;
      signedMonthDiscretionary -= amt;
      const cur = expenseByCatMap.get(catLow) ?? {
        display: cat,
        amount: 0,
        count: 0,
        merchants: new Map<string, number>(),
      };
      cur.amount -= amt;
      cur.merchants.set(merch, (cur.merchants.get(merch) ?? 0) - amt);
      expenseByCatMap.set(catLow, cur);
    } else if (k === "transfer" && fee > 0) {
      signedMonthExpense += fee;
      signedMonthDiscretionary += fee;
      const feeKey = "fees & charges";
      const cur = expenseByCatMap.get(feeKey) ?? {
        display: "Fees & Charges",
        amount: 0,
        count: 0,
        merchants: new Map<string, number>(),
      };
      cur.amount += fee;
      cur.count += 1;
      cur.merchants.set(merch || "Transfer fee", (cur.merchants.get(merch || "Transfer fee") ?? 0) + fee);
      expenseByCatMap.set(feeKey, cur);
    }
  }
  const monthExpense = Math.max(0, signedMonthExpense);
  const monthDiscretionary = Math.max(0, signedMonthDiscretionary);
  for (const [, entry] of expenseByCatMap) entry.amount = Math.max(0, entry.amount);

  // Previous month expense by category (case-insensitive, clamped after loop)
  const prevCatMap = new Map<string, number>();
  for (const r of prevExpenseRows) {
    const k = str(r.kind);
    const amt = num(r.amount_minor);
    const fee = num(r.fee_minor);
    const catLow = (str(r.category) || "Other").toLowerCase();
    if (NON_CONSUMPTION_CATEGORIES.has(catLow)) continue;
    if (k === "expense") prevCatMap.set(catLow, (prevCatMap.get(catLow) ?? 0) + amt);
    else if (k === "refund") prevCatMap.set(catLow, (prevCatMap.get(catLow) ?? 0) - amt);
    else if (k === "transfer" && fee > 0)
      prevCatMap.set("fees & charges", (prevCatMap.get("fees & charges") ?? 0) + fee);
  }
  for (const [k, v] of prevCatMap) prevCatMap.set(k, Math.max(0, v));

  // 4. Early salary ring-fenced for next month (only consumption income in liquid accounts or unassigned)
  let earlySalaryRingfenced = 0;
  for (const r of earlySalaryRows) {
    const catLow = (str(r.category) || "Other").toLowerCase();
    if (NON_CONSUMPTION_CATEGORIES.has(catLow)) continue;
    const accId = r.account_id ? str(r.account_id) : null;
    if (!accId || liquidIds.has(accId)) {
      earlySalaryRingfenced += num(r.amount_minor);
    }
  }

  // 5. Unpaid bills due this month (expanding weekly/multi-occurrence cycles) + Credit Card obligation (zero double-counting!)
  const monthEnd = `${month}-${String(daysInMonth(month)).padStart(2, "0")}`;
  const cardBillByAcc = new Map<string, number>();
  let unpaidNonCardBills = 0;
  let requiredSavings = 0;
  for (const b of bills) {
    let scheduled = 0;
    for (const _date of unpaidBillDates(b, monthEnd)) scheduled += b.expected_amount_minor;
    if (b.pay_to_account_id && creditCardIds.has(b.pay_to_account_id)) {
      cardBillByAcc.set(b.pay_to_account_id, (cardBillByAcc.get(b.pay_to_account_id) ?? 0) + scheduled);
    } else {
      unpaidNonCardBills += scheduled;
      if (b.pay_to_account_id && savingsAccIds.has(b.pay_to_account_id)) requiredSavings += scheduled;
    }
  }
  // Reserve max(actual card debt, scheduled card bill) per credit card so card spending is ALWAYS reflected in Safe-to-Spend
  let cardReserve = 0;
  for (const a of accounts) {
    if (a.type !== "credit_card") continue;
    const debt = Math.max(0, -a.balance_minor);
    const sched = cardBillByAcc.get(a.id) ?? 0;
    cardReserve += Math.max(debt, sched);
  }
  const unpaidBillsThisMonth = unpaidNonCardBills + cardReserve;

  // 6. Planned expenses grouped by month
  const plannedThisMonth = allPlanned.filter((p) => p.target_month === month);
  const plannedNextMonth = allPlanned.filter((p) => p.target_month === nextMonth);
  const plannedUndated = allPlanned.filter((p) => !p.target_month);
  const prevMonthUnfinished = allPlanned.filter((p) => p.target_month !== null && p.target_month < month);
  const plannedThisMonthMinor = plannedThisMonth.reduce((s, p) => s + p.remaining_minor, 0);

  // 7. IOUs (strict: subtract i_owe, NEVER add owed_to_me to Safe-to-Spend)
  const iOweMinor = people.reduce((s, p) => s + p.i_owe_minor, 0);
  const owedToMeMinor = people.reduce((s, p) => s + p.owed_to_me_minor, 0);

  // 8. Savings target & earmarks (sum goal contributions + unlinked net liquid<->savings transfers, filter earmarks to active liquid accounts!)
  let earmarkedLiquidMinor = 0;
  for (const r of earmarkLiquidRows) {
    const accId = r.account_id ? str(r.account_id) : null;
    if (!accId || liquidIds.has(accId)) {
      earmarkedLiquidMinor += num(r.total);
    }
  }
  earmarkedLiquidMinor = Math.max(0, earmarkedLiquidMinor);

  const countedTxIds = new Set(savedTxIdRows.map((r) => str(r.tx_id)));
  let netUnlinkedSavingsTransfers = 0;
  for (const r of monthTxRows) {
    if (str(r.kind) !== "transfer") continue;
    const txId = str(r.id);
    if (countedTxIds.has(txId)) continue;
    const fromId = r.account_id ? str(r.account_id) : "";
    const toId = r.to_account_id ? str(r.to_account_id) : "";
    if (liquidIds.has(fromId) && savingsAccIds.has(toId)) {
      netUnlinkedSavingsTransfers += num(r.amount_minor);
    } else if (savingsAccIds.has(fromId) && liquidIds.has(toId)) {
      netUnlinkedSavingsTransfers -= num(r.amount_minor);
    }
  }
  const goalSavedThisMonth = num(savedMonthRows[0]?.total);
  const savedThisMonthMinor = Math.max(0, goalSavedThisMonth + netUnlinkedSavingsTransfers);
  // Required deposits are bills, not savings already made or money available for a trade-off.
  const remainingSavingsTarget = Math.max(0, monthlyTarget.target_minor - savedThisMonthMinor - requiredSavings);

  // 9. Strict Safe-to-Spend formula
  const safeToSpend =
    locations.liquid_minor -
    unassignedOutflow -
    unpaidBillsThisMonth -
    plannedThisMonthMinor -
    iOweMinor -
    remainingSavingsTarget -
    earmarkedLiquidMinor -
    earlySalaryRingfenced;

  // 10. Days elapsed/left & Burn-rate runway
  const totalDays = daysInMonth(month);
  const curMonthNow = monthOf(today);
  const daysElapsed =
    month < curMonthNow ? totalDays : month > curMonthNow ? 0 : Math.max(1, Number(today.slice(8, 10)));
  const daysLeft = month < curMonthNow ? 0 : month > curMonthNow ? totalDays : Math.max(1, totalDays - daysElapsed + 1);

  const dailyAllowance = daysLeft > 0 ? Math.floor(safeToSpend / daysLeft) : safeToSpend;
  const dailyBurnRate = daysElapsed > 0 ? Math.round(monthDiscretionary / daysElapsed) : 0;
  const projectedRemainingSpend = dailyBurnRate * Math.max(0, daysLeft - 1);
  const projectedMonthEndSafe = safeToSpend - projectedRemainingSpend;
  const requiredDailyCap = daysLeft > 0 ? Math.max(0, Math.floor(safeToSpend / daysLeft)) : 0;

  let projectedBreachDate: string | null = null;
  if (month === curMonthNow && dailyBurnRate > 0) {
    if (safeToSpend < 0) {
      projectedBreachDate = today;
    } else if (projectedMonthEndSafe < 0) {
      const daysUntilBreach = Math.floor(safeToSpend / dailyBurnRate) + 1;
      const breach = addCalendarDays(today, daysUntilBreach);
      if (breach <= monthEnd) projectedBreachDate = breach;
    }
  }

  // 11. Budgets & Spend Drivers
  const budgetMap = new Map<string, { id: string; display: string; limit: number; month: string }>();
  for (const r of budgetRows) {
    const cat = str(r.category);
    const low = cat.toLowerCase();
    const m = str(r.month);
    const existing = budgetMap.get(low);
    if (!existing || m === month) {
      budgetMap.set(low, { id: str(r.id), display: cat, limit: num(r.limit_minor), month: m });
    }
  }

  const budgets: MoneyBudgetStatus[] = [...budgetMap.entries()]
    .map(([low, b]) => {
      const matchEntry = expenseByCatMap.get(low);
      const catName = matchEntry?.display ?? b.display;
      const spent = matchEntry?.amount ?? 0;
      const lastSpent = prevCatMap.get(low) ?? 0;
      const pct = b.limit > 0 ? Math.round((spent / b.limit) * 100) : 0;
      const monthProgressPct = Math.round((daysElapsed / totalDays) * 100);
      const paceStatus: "ok" | "watch" | "over" =
        b.limit > 0 && spent > b.limit
          ? "over"
          : (b.limit > 0 && spent * 100 >= b.limit * 80) || (pct > monthProgressPct + 15 && spent > 0)
            ? "watch"
            : "ok";
      return {
        id: b.id,
        category: catName,
        month: b.month,
        limit_minor: b.limit,
        spent_minor: spent,
        remaining_minor: b.limit - spent,
        pct,
        last_month_spent_minor: lastSpent,
        pace_status: paceStatus,
      };
    })
    .sort((a, b) => b.pct - a.pct);

  const totalPositiveCatSpend = [...expenseByCatMap.values()].reduce((s, d) => s + d.amount, 0);
  const drivers: MoneySpendDriver[] = [...expenseByCatMap.entries()]
    .filter(([, d]) => d.amount > 0)
    .map(([low, d]) => {
      const b = budgetMap.get(low);
      const last = prevCatMap.get(low) ?? 0;
      const topMerchants = [...d.merchants.entries()]
        .filter(([, amount_minor]) => amount_minor > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([merchant, amount_minor]) => ({ merchant, amount_minor }));
      return {
        category: d.display,
        spent_minor: d.amount,
        budget_minor: b ? b.limit : null,
        last_month_minor: last,
        delta_minor: d.amount - last,
        share_pct: totalPositiveCatSpend > 0 ? Math.round((d.amount / totalPositiveCatSpend) * 100) : 0,
        top_merchants: topMerchants,
      };
    })
    .sort((a, b) => b.spent_minor - a.spent_minor)
    .slice(0, 5);

  // 12. Human-readable coaching explanations
  const status: "on_track" | "caution" | "at_risk" =
    safeToSpend < 0 || projectedMonthEndSafe < -Math.max(10_000, Math.round(monthlyTarget.target_minor * 0.25))
      ? "at_risk"
      : projectedMonthEndSafe < 0 || budgets.some((b) => b.pace_status === "over")
        ? "caution"
        : "on_track";

  const explanations: string[] = [];
  if (safeToSpend < 0) {
    explanations.push(
      `You are ${formatMinor(-safeToSpend, currency)} short of covering remaining bills, planned spends, debts, and your ${formatMinor(monthlyTarget.target_minor, currency)} savings target this month.`,
    );
  } else if (projectedBreachDate) {
    const goalPhrase =
      monthlyTarget.target_minor > 0
        ? `your ${formatMinor(monthlyTarget.target_minor, currency)} savings target`
        : "your available cash buffer";
    explanations.push(
      `At your current discretionary pace (${formatMinor(dailyBurnRate, currency)}/day), you will dip into ${goalPhrase} around ${projectedBreachDate}. Keeping daily spend under ${formatMinor(requiredDailyCap, currency)}/day stays on track.`,
    );
  } else if (daysLeft > 0) {
    explanations.push(
      `You have ${formatMinor(safeToSpend, currency)} safe to spend across ${daysLeft} day${daysLeft === 1 ? "" : "s"} (${formatMinor(dailyAllowance, currency)}/day)${monthlyTarget.target_minor > 0 ? ` with your ${formatMinor(monthlyTarget.target_minor, currency)} savings target protected` : ""}.`,
    );
  }
  if (earlySalaryRingfenced > 0) {
    explanations.push(
      `${formatMinor(earlySalaryRingfenced, currency)} in early salary is ring-fenced for next month and excluded from this month's Safe-to-Spend.`,
    );
  }
  if (unassignedCount > 0) {
    explanations.push(
      `${unassignedCount} transaction${unassignedCount === 1 ? "" : "s"} (${formatMinor(Math.abs(unassignedOutflow), currency)}) have no account assigned yet — already counted in Safe-to-Spend; assign Bank/MFS/Cash to tighten per-account balances.`,
    );
  }
  const topDriver = drivers[0];
  if (topDriver && topDriver.spent_minor > 0) {
    const budgetPart = topDriver.budget_minor
      ? ` (${Math.round((topDriver.spent_minor / topDriver.budget_minor) * 100)}% of ${formatMinor(topDriver.budget_minor, currency)} budget)`
      : "";
    const deltaPart =
      topDriver.last_month_minor > 0 && topDriver.delta_minor > 0
        ? `, up ${formatMinor(topDriver.delta_minor, currency)} vs. last month`
        : "";
    explanations.push(
      `Top spend driver: ${topDriver.category} at ${formatMinor(topDriver.spent_minor, currency)}${budgetPart}${deltaPart}.`,
    );
  }

  // Net worth uses signed credit_card_minor so positive card refunds/credits are preserved!
  const netWorth =
    locations.liquid_minor + locations.savings_minor + locations.credit_card_minor - unassignedOutflow - iOweMinor;

  const guardrails: MoneyGuardrails = {
    month,
    currency,
    days_in_month: totalDays,
    days_elapsed: daysElapsed,
    days_left: daysLeft,
    liquid_total_minor: locations.liquid_minor,
    savings_accounts_minor: locations.savings_minor,
    credit_card_debt_minor: creditCardDebt,
    net_worth_minor: netWorth,
    unassigned_net_outflow_minor: unassignedOutflow,
    unassigned_count: unassignedCount,
    unpaid_bills_this_month_minor: unpaidBillsThisMonth,
    planned_this_month_minor: plannedThisMonthMinor,
    i_owe_minor: iOweMinor,
    owed_to_me_minor: owedToMeMinor,
    monthly_savings_target_minor: monthlyTarget.target_minor,
    monthly_savings_is_override: monthlyTarget.is_override,
    saved_this_month_minor: savedThisMonthMinor,
    remaining_savings_target_minor: remainingSavingsTarget,
    earmarked_liquid_minor: earmarkedLiquidMinor,
    early_salary_ringfenced_minor: earlySalaryRingfenced,
    safe_to_spend_minor: safeToSpend,
    daily_allowance_minor: dailyAllowance,
    month_income_minor: monthIncome,
    month_expense_minor: monthExpense,
    month_discretionary_minor: monthDiscretionary,
    daily_burn_rate_minor: dailyBurnRate,
    projected_month_end_safe_minor: projectedMonthEndSafe,
    projected_savings_breach_date: projectedBreachDate,
    required_daily_cap_minor: requiredDailyCap,
    status,
    drivers,
    explanations,
  };

  const incomeBySource = [...incomeBySourceMap.values()]
    .map((v) => ({ source: v.display, amount_minor: v.amount, count: v.count }))
    .sort((a, b) => b.amount_minor - a.amount_minor);
  const expenseByCategory = [...expenseByCatMap.values()]
    .filter((v) => v.amount > 0)
    .map((v) => ({ category: v.display, amount_minor: v.amount, count: v.count }))
    .sort((a, b) => b.amount_minor - a.amount_minor);

  return {
    month,
    today,
    currency,
    locations,
    accounts,
    guardrails,
    goals,
    budgets,
    upcoming_bills: bills,
    planned_this_month: plannedThisMonth,
    planned_next_month: plannedNextMonth,
    planned_undated: plannedUndated,
    people,
    income_by_source: incomeBySource,
    expense_by_category: expenseByCategory,
    recent_transactions: recentTxRows.map((r) => txView(r, accountNames)),
    categories,
    previous_month_unfinished_planned: prevMonthUnfinished,
  };
}

/** Deterministic "Can I afford X?" check with exact Safe-to-Spend & Savings trade-offs. */
export async function checkAffordability(
  ws: Db,
  settings: Settings,
  input: { amount_minor?: unknown; amount?: unknown; month?: string | undefined; title?: string | undefined },
): Promise<MoneyAffordabilityResult> {
  const amountMinor = parseMinor(input.amount_minor, input.amount, "amount");
  const summary = await getMoneySummary(ws, settings, { month: input.month });
  const g = summary.guardrails;
  const currency = g.currency;

  const safeBefore = g.safe_to_spend_minor;
  const safeAfter = safeBefore - amountMinor;
  const dailyBefore = g.daily_allowance_minor;
  const dailyAfter = g.days_left > 0 ? Math.floor(safeAfter / g.days_left) : safeAfter;

  const savingsTarget = g.monthly_savings_target_minor;
  const savingsShortfall = safeAfter < 0 ? Math.min(g.remaining_savings_target_minor, -safeAfter) : 0;
  const savingsRemainingAfter = Math.max(0, savingsTarget - savingsShortfall);

  let verdict: MoneyAffordabilityResult["verdict"];
  if (safeAfter >= Math.max(0, g.daily_burn_rate_minor * Math.max(1, g.days_left - 1))) {
    verdict = "comfortable";
  } else if (safeAfter >= 0) {
    verdict = "tight";
  } else if (safeAfter + g.remaining_savings_target_minor >= 0 && g.remaining_savings_target_minor > 0) {
    verdict = "cuts_savings";
  } else {
    verdict = "over_budget";
  }

  const label = input.title
    ? `"${input.title}" (${formatMinor(amountMinor, currency)})`
    : formatMinor(amountMinor, currency);
  const tradeoffs: string[] = [];
  let summaryText = "";

  if (verdict === "comfortable") {
    summaryText = `Yes — you can afford ${label} comfortably. Safe-to-Spend drops from ${formatMinor(safeBefore, currency)} to ${formatMinor(safeAfter, currency)} (${formatMinor(dailyAfter, currency)}/day left), with your ${formatMinor(savingsTarget, currency)} savings target fully intact.`;
  } else if (verdict === "tight") {
    summaryText = `Affordable, but tight: buying ${label} leaves ${formatMinor(safeAfter, currency)} Safe-to-Spend (${formatMinor(dailyAfter, currency)}/day for ${g.days_left} days).`;
    tradeoffs.push(
      `Keep daily discretionary spend under ${formatMinor(Math.max(0, dailyAfter), currency)}/day to protect your ${formatMinor(savingsTarget, currency)} savings goal.`,
    );
  } else if (verdict === "cuts_savings") {
    summaryText = `Buying ${label} dips into this month's savings target by ${formatMinor(savingsShortfall, currency)} (reducing saved target from ${formatMinor(savingsTarget, currency)} to ${formatMinor(savingsRemainingAfter, currency)}).`;
    tradeoffs.push(
      `Either lower ${g.month}'s savings target to ${formatMinor(savingsRemainingAfter, currency)} or defer a planned spend.`,
    );
  } else {
    summaryText = `Not safely affordable right now: buying ${label} leaves you ${formatMinor(-safeAfter, currency)} short after bills (${formatMinor(g.unpaid_bills_this_month_minor, currency)}), planned spends (${formatMinor(g.planned_this_month_minor, currency)}), and savings (${formatMinor(g.remaining_savings_target_minor, currency)}).`;
    tradeoffs.push("Consider scheduling it as a planned expense for next month instead.");
  }

  if (summary.planned_this_month.length > 0 && verdict !== "comfortable") {
    const topPlan = summary.planned_this_month[0];
    if (topPlan) {
      tradeoffs.push(
        `You also have "${topPlan.title}" (~${formatMinor(topPlan.remaining_minor, currency)}) planned for ${g.month}.`,
      );
    }
  }

  return {
    amount_minor: amountMinor,
    month: g.month,
    currency,
    verdict,
    safe_before_minor: safeBefore,
    safe_after_minor: safeAfter,
    daily_allowance_before_minor: dailyBefore,
    daily_allowance_after_minor: dailyAfter,
    savings_target_minor: savingsTarget,
    savings_remaining_after_minor: savingsRemainingAfter,
    summary: summaryText,
    tradeoffs,
  };
}

/** Multi-month cashflow forecast in ONE Turso subrequest, expanding weekly/monthly/quarterly/yearly bills accurately. */
export async function getCashflowForecast(ws: Db, settings: Settings, months = 3): Promise<MoneyForecastMonth[]> {
  ws = moneyDb(ws, settings);
  const count = Math.min(Math.max(Math.trunc(months) || 3, 1), 12);
  const tz = settings.user.timezone || "UTC";
  const today = todayInTz(tz);
  const startMonth = monthOf(today);
  const endMonth = addMonths(startMonth, count - 1);
  const endMonthLastDay = `${endMonth}-${String(daysInMonth(endMonth)).padStart(2, "0")}`;
  const defaultTarget = settings.money?.default_monthly_savings_minor ?? 0;

  const nonConsList = [...NON_CONSUMPTION_CATEGORIES].map(() => "?").join(", ");
  const nonConsArgs = [...NON_CONSUMPTION_CATEGORIES];
  const liquidTypes = [...LIQUID_ACCOUNT_TYPES];
  const savingsTypes = [...SAVINGS_ACCOUNT_TYPES];
  const [
    accRows = [],
    billRows = [],
    plannedRows = [],
    pastIncomeRows = [],
    targetRows = [],
    futureIncomeRows = [],
    savedRows = [],
  ] = await ws.many([
    { sql: "SELECT id, name, type, archived FROM money_accounts" },
    { sql: "SELECT * FROM money_bills WHERE status IN ('active', 'trial') ORDER BY next_due_date ASC" },
    { sql: "SELECT * FROM money_planned_expenses WHERE status IN ('planned', 'partial')" },
    {
      // Average up to three completed months with recorded income; no history means zero.
      sql: `SELECT budget_month, SUM(amount_minor) AS total
              FROM money_transactions
              WHERE deleted_at IS NULL AND kind = 'income' AND budget_month < ?
                AND LOWER(category) NOT IN (${nonConsList})
              GROUP BY budget_month ORDER BY budget_month DESC LIMIT 3`,
      args: [startMonth, ...nonConsArgs],
    },
    {
      sql: "SELECT month, savings_target_minor, currency FROM money_monthly_targets WHERE month >= ? AND month <= ?",
      args: [startMonth, endMonth],
    },
    {
      sql: `SELECT budget_month, SUM(amount_minor) AS total FROM money_transactions
              WHERE deleted_at IS NULL AND kind = 'income' AND budget_month >= ? AND budget_month <= ?
                AND LOWER(category) NOT IN (${nonConsList})
              GROUP BY budget_month`,
      args: [startMonth, endMonth, ...nonConsArgs],
    },
    // Mirror summary progress: contributions plus net liquid/savings transfers not linked to a contribution.
    {
      sql: `WITH contributions AS (
                SELECT month, tx_id, amount_minor FROM money_savings_contributions
                WHERE deleted_at IS NULL AND month BETWEEN ? AND ?
              ), accounts AS (
                SELECT id, CASE WHEN type IN (${liquidTypes.map(() => "?")}) THEN 1
                                WHEN type IN (${savingsTypes.map(() => "?")}) THEN -1 END AS side
                FROM money_accounts WHERE archived = 0
              )
              SELECT month, MAX(0, SUM(amount_minor)) AS saved FROM (
                SELECT month, amount_minor FROM contributions
                UNION ALL
                SELECT t.budget_month, src.side * t.amount_minor
                FROM money_transactions t
                JOIN accounts src ON src.id = t.account_id
                JOIN accounts dst ON dst.id = t.to_account_id AND dst.side = -src.side
                WHERE t.kind = 'transfer' AND t.deleted_at IS NULL AND t.budget_month BETWEEN ? AND ?
                  AND NOT EXISTS (SELECT 1 FROM contributions c WHERE c.month = t.budget_month AND c.tx_id = t.id)
              ) GROUP BY month`,
      args: [startMonth, endMonth, ...liquidTypes, ...savingsTypes, startMonth, endMonth],
    },
  ]);

  checkTargetUnits(targetRows, settings);
  const names = new Map(accRows.map((a) => [str(a.id), str(a.name)]));
  const savingsAccIds = new Set(
    accRows.filter((a) => !num(a.archived) && SAVINGS_ACCOUNT_TYPES.has(str(a.type) as never)).map((a) => str(a.id)),
  );
  const bills = billRows.map((r) => billView(r, names, today));
  const planned = plannedRows.map((r) => plannedView(r, names));
  const targetByMonth = new Map(targetRows.map((r) => [str(r.month), num(r.savings_target_minor)]));
  const savedByMonth = new Map(savedRows.map((r) => [str(r.month), num(r.saved)]));
  const incomeByMonth = new Map(futureIncomeRows.map((r) => [str(r.budget_month), num(r.total)]));
  const avgIncome =
    pastIncomeRows.length > 0
      ? Math.round(pastIncomeRows.reduce((s, r) => s + num(r.total), 0) / pastIncomeRows.length)
      : 0;

  // Pre-expand all active/trial bill occurrences across [startMonth, endMonth] (overdue lands in startMonth).
  const requiredByMonth = new Map<string, number>();
  const billsByMonth = new Map<string, MoneyForecastMonth["bill_items"]>();
  for (const b of bills) {
    const required = b.pay_to_account_id && savingsAccIds.has(b.pay_to_account_id);
    for (const due of unpaidBillDates(b, endMonthLastDay)) {
      let bucket = monthOf(due);
      if (bucket < startMonth) bucket = startMonth;
      const list = billsByMonth.get(bucket) ?? [];
      list.push({ id: b.id, name: b.name, due_date: due, amount_minor: b.expected_amount_minor });
      billsByMonth.set(bucket, list);
      if (required) requiredByMonth.set(bucket, (requiredByMonth.get(bucket) ?? 0) + b.expected_amount_minor);
    }
  }

  const out: MoneyForecastMonth[] = [];
  for (let i = 0; i < count; i++) {
    const m = addMonths(startMonth, i);
    const recordedIncome = incomeByMonth.get(m) ?? 0;
    const expectedIncome = Math.max(recordedIncome, avgIncome);
    const billItems = billsByMonth.get(m) ?? [];
    const plannedItems = planned
      .filter((p) => p.target_month === m)
      .map((p) => ({ id: p.id, title: p.title, due_date: p.due_date, remaining_minor: p.remaining_minor }));

    const billsMinor = billItems.reduce((s, x) => s + x.amount_minor, 0);
    const plannedMinor = plannedItems.reduce((s, x) => s + x.remaining_minor, 0);
    const targetMinor = Math.max(
      0,
      (targetByMonth.get(m) ?? defaultTarget) - (savedByMonth.get(m) ?? 0) - (requiredByMonth.get(m) ?? 0),
    );
    const projectedFree = expectedIncome - billsMinor - plannedMinor - targetMinor;

    out.push({
      month: m,
      expected_income_minor: expectedIncome,
      ringfenced_income_minor: i > 0 ? recordedIncome : 0,
      bills_minor: billsMinor,
      planned_minor: plannedMinor,
      savings_target_minor: targetMinor,
      projected_free_minor: projectedFree,
      bill_items: billItems,
      planned_items: plannedItems,
    });
  }
  return out;
}

export type PostLogBudgetAlert = {
  category: string;
  pct: number;
  threshold: 80 | 100;
  spent_minor: number;
  limit_minor: number;
  top_merchants: string[];
};

/** Builds a concise one-line pulse shown after logging one or more expenses (for Telegram & MCP). */
export async function buildPostLogPulse(
  ws: Db,
  settings: Settings,
  categories?: string | string[],
): Promise<{
  pulse: string;
  month: string;
  budget_alert?: PostLogBudgetAlert;
  budget_alerts?: PostLogBudgetAlert[];
}> {
  const summary = await getMoneySummary(ws, settings);
  const g = summary.guardrails;
  const cur = g.currency;
  const parts: string[] = [];

  const catList = Array.isArray(categories)
    ? [...new Set(categories.map((c) => c.trim()).filter(Boolean))]
    : categories?.trim()
      ? [categories.trim()]
      : [];

  const budgetAlerts: PostLogBudgetAlert[] = [];
  const seenCats = new Set<string>();
  for (const cat of catList) {
    const low = cat.toLowerCase();
    if (seenCats.has(low)) continue;
    seenCats.add(low);
    const b = summary.budgets.find((x) => x.category.toLowerCase() === low);
    if (!b || b.limit_minor <= 0) continue;
    parts.push(`${b.category}: ${formatMinor(b.spent_minor, cur)}/${formatMinor(b.limit_minor, cur)} (${b.pct}%)`);
    // Exact integer threshold checks so 79.5% / 99.5% rounding never fires alerts early
    const crossed100 = b.spent_minor >= b.limit_minor;
    const crossed80 = b.spent_minor * 100 >= b.limit_minor * 80;
    if (crossed80) {
      const drv = g.drivers.find((d) => d.category.toLowerCase() === low);
      budgetAlerts.push({
        category: b.category,
        pct: b.pct,
        threshold: crossed100 ? 100 : 80,
        spent_minor: b.spent_minor,
        limit_minor: b.limit_minor,
        top_merchants: drv?.top_merchants.map((m) => `${m.merchant} (${formatMinor(m.amount_minor, cur)})`) ?? [],
      });
    }
  }
  parts.push(
    `Safe to spend: ${formatMinor(g.safe_to_spend_minor, cur)} (${formatMinor(g.daily_allowance_minor, cur)}/day)`,
  );
  if (g.monthly_savings_target_minor > 0) {
    const ok = g.safe_to_spend_minor >= 0 && !g.projected_savings_breach_date;
    parts.push(
      ok
        ? `${formatMinor(g.monthly_savings_target_minor, cur)} savings intact`
        : `⚠ savings target at risk${g.projected_savings_breach_date ? ` (~${g.projected_savings_breach_date})` : ""}`,
    );
  }
  const firstAlert = budgetAlerts[0];
  return {
    pulse: parts.join(" · "),
    month: g.month,
    ...(firstAlert ? { budget_alert: firstAlert } : {}),
    ...(budgetAlerts.length > 0 ? { budget_alerts: budgetAlerts } : {}),
  };
}

/** Enrichment is not part of the financial commit. Only call after recording all known receipts. */
export async function postLogSummary(ws: Db, settings: Settings, categories: string[]) {
  if (!categories.length) return { summary_status: "not_requested" as const };
  try {
    return { summary_status: "available" as const, ...(await buildPostLogPulse(ws, settings, categories)) };
  } catch {
    return { summary_status: "unavailable" as const };
  }
}
