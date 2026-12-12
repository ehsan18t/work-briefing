// Telegram Money UI, intent execution, zero-AI commands (/money, /bills, /spend), inline callbacks,
// and proactive cron alerts (bill soft/hard deadlines, pace/savings-risk warnings, weekly & month-end digests).

import type { MoneyAccountView, MoneyBillView, Settings } from "../../shared/types.ts";
import { budgetLeft, type SubrequestBudget, spendBudget } from "./calendar_sync.ts";
import { type Db, str } from "./db.ts";
import { HttpError } from "./http.ts";
import {
  addMonths,
  assignTransactionAccounts,
  deleteTransaction,
  formatMinor,
  listAccounts,
  monthOf,
  reconcileAccount,
  searchTransactions,
} from "./money.ts";
import { postLedgerBatch } from "./money_batch.ts";
import { type Capture, markCaptureSent } from "./money_capture.ts";
import { moneyDb } from "./money_currency.ts";
import { checkAffordability, getCashflowForecast, getMoneySummary, postLogSummary } from "./money_guard.ts";
import {
  applyMonthClose,
  completePlannedExpense,
  contributeToSavingsGoal,
  listBills,
  payBill,
  recordIou,
  saveBill,
  savePlannedExpense,
  saveSavingsGoal,
  setBudget,
  setMonthlySavingsTarget,
  settleIou,
  snoozeBill,
} from "./money_plan.ts";
import { addCalendarDays } from "./reminders.ts";
import { escHtml, type InlineButton, sendTelegram } from "./telegram.ts";
import { now } from "./users.ts";

export const MONEY_TELEGRAM_PROMPT_RULES = [
  "Money actions (leave account omitted/empty if the user did NOT mention Bank/bKash/Cash so it stays Unassigned!):",
  "- money_log: log 1 or more transactions in `items` array (each item: kind='expense'|'income'|'transfer'|'refund', amount, fee, account, to_account, category, merchant, note, tags, occurred_on, budget_month, split_with=[{person, amount?}]). Use kind='transfer' for ATM withdrawals ('withdrew 10k from bank' -> to_account='Cash') and bKash/Nagad cash-outs (include fee).",
  "- money_summary: user asks how much money they have, bank/bkash/cash balance, safe to spend, or spending summary (optional month='YYYY-MM').",
  "- money_afford: user asks 'can I afford X?' (amount, title).",
  "- money_unassigned: user asks to see spending/transactions without an account assigned.",
  "- money_assign: user labels previously unassigned TX-xxxx transactions with accounts (assignments=[{id, account}]).",
  "- money_plan: schedule a future planned spend with exact date or target_month TBD (title, amount, category, target_month='YYYY-MM', due_date, emi_months, create_task=true|false, notes).",
  "- money_pay_planned: mark a planned spend PE-xxx paid (target_id, amount, account).",
  "- money_bill: create/update a recurring bill (name, amount, amount_kind='fixed'|'variable', category, due_day, soft_due_day, soft_days_before, cycle, account, pay_to_account, status).",
  "- money_pay_bill: pay a bill BL-xxx (target_id, amount, account).",
  "- money_iou: record lending/borrowing (person, direction='owed_to_me'|'i_owe', amount, account, is_preexisting, due_date, note).",
  "- money_settle_iou: settle or forgive an IOU by ID or person name (target_id or person, amount, account, forgive).",
  "- money_goal: create a savings goal or contribute/earmark money (mode='create'|'contribute'|'monthly_target', name/goal, target, amount, kind='earmark'|'transfer', account, to_account, month).",
  "- money_reconcile: snap account balance to actual cash/bank amount (account, actual_balance).",
  "- money_budget: set a monthly category budget (category, limit).",
  "- money_forecast: user asks about next month / upcoming cashflow forecast (months).",
].join("\n");

export const MONEY_ACTIONS = new Set([
  "money_log",
  "money_summary",
  "money_afford",
  "money_unassigned",
  "money_assign",
  "money_plan",
  "money_pay_planned",
  "money_bill",
  "money_pay_bill",
  "money_iou",
  "money_settle_iou",
  "money_goal",
  "money_reconcile",
  "money_budget",
  "money_forecast",
]);

function canOneTapPayBill(b: MoneyBillView): boolean {
  if (b.amount_kind === "variable" && b.expected_amount_minor <= 0) return false;
  if (b.pay_to_account_id && !b.account_id) return false;
  return true;
}

/** Deduplicates category budget threshold alerts so 80% / 100% only fires once per (month, category, threshold). */
async function claimBudgetAlertDedup(ws: Db, month: string, category: string, threshold: 80 | 100): Promise<boolean> {
  const key = `money:budget:${month}:${category.toLowerCase()}:${threshold}`;
  const rows = await ws.all(
    "INSERT OR IGNORE INTO notification_log (dedup_key, sent_at) VALUES (?, ?) RETURNING dedup_key",
    [key, now()],
  );
  return rows.length > 0;
}

export async function formatMoneySummaryHtml(ws: Db, settings: Settings, month?: string): Promise<string> {
  const s = await getMoneySummary(ws, settings, { month });
  const g = s.guardrails;
  const cur = s.currency;
  const statusIcon = g.status === "on_track" ? "🟢" : g.status === "caution" ? "🟡" : "🔴";
  const lines = [
    `<b>Money Summary (${escHtml(s.month)})</b> ${statusIcon}`,
    `<b>Safe to spend:</b> ${escHtml(formatMinor(g.safe_to_spend_minor, cur))} (${escHtml(formatMinor(g.daily_allowance_minor, cur))}/day · ${g.days_left}d left)`,
    "",
    "<b>Where your money is:</b>",
    `• Bank: ${escHtml(formatMinor(s.locations.bank_minor, cur))}`,
    `• Mobile Banking: ${escHtml(formatMinor(s.locations.mfs_minor, cur))}`,
    `• Cash: ${escHtml(formatMinor(s.locations.cash_minor, cur))}`,
  ];
  if (s.locations.savings_minor > 0)
    lines.push(`• Savings / DPS: ${escHtml(formatMinor(s.locations.savings_minor, cur))}`);
  if (g.credit_card_debt_minor > 0)
    lines.push(`• Credit Card owed: ${escHtml(formatMinor(g.credit_card_debt_minor, cur))}`);
  if (s.locations.unassigned_count > 0) {
    lines.push(
      `• <i>${s.locations.unassigned_count} unassigned transaction(s) (${escHtml(formatMinor(Math.abs(s.locations.unassigned_outflow_minor), cur))})</i>`,
    );
  }
  lines.push(
    "",
    `<b>${escHtml(s.month)}:</b> +${escHtml(formatMinor(g.month_income_minor, cur))} in · −${escHtml(formatMinor(g.month_expense_minor, cur))} spent · Burn: ${escHtml(formatMinor(g.daily_burn_rate_minor, cur))}/d`,
  );
  if (g.monthly_savings_target_minor > 0) {
    lines.push(
      `<b>Monthly savings:</b> ${escHtml(formatMinor(g.saved_this_month_minor, cur))} / ${escHtml(formatMinor(g.monthly_savings_target_minor, cur))}`,
    );
  }
  if (s.goals.length > 0) {
    const goal = s.goals[0];
    if (goal) {
      lines.push(
        `<b>Goal (${escHtml(goal.name)}):</b> ${escHtml(formatMinor(goal.saved_minor, cur))} / ${escHtml(formatMinor(goal.target_minor, cur))} (${goal.pct}%${goal.planned_eta_month ? ` · ETA ${goal.planned_eta_month}` : ""})`,
      );
    }
  }
  if (g.explanations.length > 0) {
    lines.push("", `<i>${escHtml(g.explanations[0] ?? "")}</i>`);
  }
  return lines.join("\n");
}

export async function formatBillsHtml(
  ws: Db,
  settings: Settings,
): Promise<{ html: string; buttons?: InlineButton[][] }> {
  const bills = await listBills(moneyDb(ws, settings), settings);
  if (bills.length === 0) return { html: "No recurring bills configured yet." };
  const cur = settings.money?.currency || "BDT";
  const lines = ["<b>Recurring Bills</b>"];
  const buttons: InlineButton[][] = [];
  for (const b of bills.slice(0, 10)) {
    const badge =
      b.urgency === "overdue"
        ? "🔴 OVERDUE"
        : b.urgency === "hard_due"
          ? "🔴 HARD DUE TODAY"
          : b.urgency === "soft_due"
            ? "🟠 SOFT DEADLINE"
            : b.urgency === "soon"
              ? "🟡 Due soon"
              : "⚪";
    const payHint = canOneTapPayBill(b) ? "" : " <i>(reply with amount/account to pay)</i>";
    lines.push(
      `${badge} <b>${escHtml(b.name)}</b> (${escHtml(b.id)}) — ${escHtml(formatMinor(b.expected_amount_minor, cur))}${payHint}\n   Hard: ${escHtml(b.next_due_date)}${b.next_soft_due_date ? ` · Soft: ${escHtml(b.next_soft_due_date)}` : ""}`,
    );
    if (b.urgency !== "ok" && buttons.length < 4) {
      const row: InlineButton[] = [];
      if (canOneTapPayBill(b)) {
        row.push({ text: `✓ Paid ${b.name.slice(0, 18)}`, callback_data: `bill:pay:${b.id}:${b.next_due_date}` });
      }
      row.push({ text: "Snooze 2d", callback_data: `bill:snooze:${b.id}:${b.next_due_date}` });
      buttons.push(row);
    }
  }
  return { html: lines.join("\n"), ...(buttons.length ? { buttons } : {}) };
}

const QUICK_SPEND_TYPE_KEYWORDS: Record<string, string> = {
  bank: "bank",
  mfs: "mfs",
  cash: "cash",
  wallet: "cash",
  card: "credit_card",
  cc: "credit_card",
  savings: "savings",
  dps: "dps_fdr",
  fdr: "dps_fdr",
};

/** Strict trailing account match for /spend: exact ID/name/alias or unambiguous type keyword (never fuzzy substrings like "car" -> "Credit Card"). */
function matchQuickSpendAccount(accounts: MoneyAccountView[], phrase: string): MoneyAccountView | null {
  const q = phrase.trim().toLowerCase();
  if (!q) return null;
  const active = accounts.filter((a) => !a.archived);
  const exact = active.find(
    (a) => a.id.toLowerCase() === q || a.name.toLowerCase() === q || a.aliases.some((al) => al.toLowerCase() === q),
  );
  if (exact) return exact;
  const targetType = QUICK_SPEND_TYPE_KEYWORDS[q];
  if (targetType) {
    const byType = active.filter((a) => a.type === targetType);
    if (byType.length === 1 && byType[0]) return byType[0];
  }
  return null;
}

/** Zero-AI quick shortcut: `/spend 450 lunch bkash` or `/spend 3000 shoes` or `/spend 450 lunch city bank` */
export async function quickSpendItem(ws: Db, settings: Settings, arg: string) {
  ws = moneyDb(ws, settings, true);
  const parts = arg.trim().split(/\s+/).filter(Boolean);
  const amt = Number((parts[0] ?? "").replace(/,/g, ""));
  if (!Number.isFinite(amt) || amt <= 0) {
    return { html: "Usage: <code>/spend 450 lunch bkash</code> (account is optional — omit for Unassigned)." };
  }
  const rest = parts.slice(1);
  const accounts = await listAccounts(ws, { includeArchived: true });
  let matchedAccount: string | undefined;
  if (rest.length >= 2) {
    const acc2 = matchQuickSpendAccount(accounts, `${rest[rest.length - 2]} ${rest[rest.length - 1]}`);
    if (acc2) {
      matchedAccount = acc2.id;
      rest.splice(-2, 2);
    }
  }
  if (!matchedAccount && rest.length >= 1) {
    const acc1 = matchQuickSpendAccount(accounts, rest[rest.length - 1] ?? "");
    if (acc1) {
      matchedAccount = acc1.id;
      rest.pop();
    }
  }
  const label = rest.join(" ") || "Quick spend";
  return {
    item: {
      kind: "expense",
      amount: amt,
      ...(matchedAccount ? { account_id: matchedAccount } : {}),
      merchant: label.slice(0, 120),
      note: label.slice(0, 500),
    },
  };
}

export async function handleQuickSpendCommand(ws: Db, settings: Settings, arg: string) {
  const result = await quickSpendItem(ws, settings, arg);
  if (!result.item) return { html: result.html, buttons: [] };
  return renderTelegramLog(ws, settings, [result.item], false);
}

// Bound the *escaped* length, so even a full valid batch retains all positions / IDs in
// Telegram's 3900-character HTML transport. Optional context follows the mandatory receipt lines.
function receiptLabel(value: string, limit: number) {
  let text = "";
  for (const c of value) {
    const char = escHtml(c === "\n" || c === "\r" ? " " : c);
    if (text.length + char.length > limit) return `${text}…`;
    text += char;
  }
  return text;
}

export async function renderTelegramLog(
  ws: Db,
  settings: Settings,
  items: unknown,
  smart: boolean,
  deliveryKey?: string,
  fixedAccounts?: { refused: Record<string, string> },
) {
  ws = moneyDb(ws, settings, true);
  const { batch, expenseCategories } = await postLedgerBatch(
    ws,
    settings,
    items,
    "telegram",
    deliveryKey,
    fixedAccounts,
  );
  const lines = [
    `<b>Logged ${batch.posted} item${batch.posted === 1 ? "" : "s"}</b> of ${batch.requested}${smart ? " <i>[3.8 Flash]</i>" : ""}`,
  ];
  const buttons: InlineButton[][] = [];
  let interrupted = false;
  for (const r of batch.results) {
    if (r.status !== "posted") {
      const label = r.status === "unknown" ? "not confirmed" : r.status === "rejected" ? "rejected" : "not attempted";
      interrupted ||= r.status !== "rejected";
      lines.push(
        `#${r.position} <b>${label}</b>: ${receiptLabel(r.status === "unknown" ? "Check the ledger before sending a new Money message." : r.message, 170)}`,
      );
      continue;
    }
    const t = r.transaction;
    const sign = t.kind === "income" || t.kind === "refund" ? "+" : t.kind === "expense" ? "−" : "";
    const accounts = t.to_account_name ? `${t.account_name} -> ${t.to_account_name}` : t.account_name;
    const fee = t.fee_minor > 0 ? ` (+${formatMinor(t.fee_minor, t.currency)} fee)` : "";
    const bm = t.budget_month !== t.occurred_on.slice(0, 7) ? ` [assigned to ${t.budget_month}]` : "";
    lines.push(
      `#${r.position} <code>${escHtml(t.id)}</code> · ${sign}<b>${escHtml(formatMinor(t.amount_minor, t.currency))}</b>${escHtml(fee)} · ${receiptLabel(t.merchant || t.category, 80)} (${receiptLabel(accounts, 65)})${escHtml(bm)}`,
    );
    const last = buttons.at(-1);
    const button = { text: `↩ Undo ${t.id}`, callback_data: `tx:undo:${t.id}` };
    if (last && last.length < 2) last.push(button);
    else buttons.push([button]);
  }
  const receiptLines = [...lines];
  const cfg = settings.notifications;
  const extra = await postLogSummary(
    ws,
    settings,
    cfg.money_post_log_pulse || cfg.money_budget_alerts ? expenseCategories : [],
  );
  if (extra.summary_status === "unavailable") {
    const unavailable = "<i>Summary unavailable. The receipt IDs above are unchanged.</i>";
    lines.push(unavailable);
    receiptLines.push(unavailable);
  }
  if (extra.summary_status === "available") {
    let alertsUnavailable = false;
    const alerts = [];
    if (cfg.money_budget_alerts) {
      for (const ba of extra.budget_alerts ?? []) {
        try {
          if (await claimBudgetAlertDedup(ws, extra.month, ba.category, ba.threshold)) {
            const top = ba.top_merchants.length ? ` Top: ${ba.top_merchants.join(", ")}.` : "";
            alerts.push(
              `⚠ <b>Budget alert (${ba.threshold}%+):</b> ${escHtml(ba.category)} is at ${ba.pct}% (${escHtml(formatMinor(ba.spent_minor, settings.money.currency))} / ${escHtml(formatMinor(ba.limit_minor, settings.money.currency))}).${escHtml(top)}`,
            );
          }
        } catch {
          alertsUnavailable = true;
          break;
        }
      }
    }
    if (alertsUnavailable) {
      const unavailable = "<i>Budget alert unavailable. The receipt IDs above are unchanged.</i>";
      lines.push(unavailable);
      receiptLines.push(unavailable);
    }
    if (cfg.money_post_log_pulse) lines.push(`<i>${escHtml(extra.pulse)}</i>`);
    lines.push(...alerts);
  }
  return { html: lines.join("\n"), receiptHtml: receiptLines.join("\n"), buttons, interrupted };
}

export async function deliverMoneyCapture(
  ws: Db,
  settings: Settings,
  env: Env,
  chatId: string,
  key: string,
  stored: Capture,
) {
  if (stored === "sent") return;
  if (stored === "expired") {
    await sendTelegram(
      env,
      chatId,
      "This Money capture has expired. Check the ledger for any earlier receipts; no items were posted by this redelivery.",
    );
    return;
  }
  if ("receipt" in stored) {
    // A previous send had an uncertain outcome. A duplicate acknowledgement is safe.
    try {
      await sendTelegram(env, chatId, stored.receipt.html, stored.receipt.buttons);
      await markCaptureSent(ws, key);
    } catch {
      console.error("telegram money acknowledgement unavailable");
    }
    return;
  }
  if (stored.currency !== settings.money.currency) {
    await sendTelegram(
      env,
      chatId,
      "The currency changed since this Money capture. Nothing new was posted. Check the ledger before making a new entry.",
    );
    return;
  }
  let out: Awaited<ReturnType<typeof renderTelegramLog>>;
  try {
    out = await renderTelegramLog(ws, settings, stored.items, stored.smart, key, stored);
  } catch {
    await sendTelegram(
      env,
      chatId,
      "Money could not confirm this capture. Check the ledger before sending a new message.",
    );
    return;
  }
  if (!out.interrupted) {
    // On lost delivery, repeat the definitive per-item acknowledgement, not financial
    // work. Discard the parsed fields and optional budget/balance details.
    const ready = JSON.stringify({
      expires: stored.expires,
      receipt: { html: out.receiptHtml, buttons: out.buttons },
    });
    await ws
      .run("UPDATE money_meta SET value = ? WHERE key = ? AND value = ?", [ready, key, JSON.stringify(stored)])
      .catch(() => undefined); // even if this fails, the original ledger keys still protect replay
  }
  try {
    await sendTelegram(env, chatId, out.html, out.buttons);
    if (!out.interrupted) await markCaptureSent(ws, key);
  } catch {
    // Don't turn an acknowledgement delivery/cleanup failure into a request to pay again.
    console.error("telegram money acknowledgement unavailable");
  }
}

export async function executeMoneyIntent(
  ws: Db,
  settings: Settings,
  intent: Record<string, unknown>,
  usedSmart: boolean,
): Promise<{ html: string; buttons?: InlineButton[][] }> {
  const action = String(intent.action ?? "");
  const readOnly = ["money_summary", "money_afford", "money_unassigned", "money_forecast"].includes(action);
  ws = moneyDb(ws, settings, !readOnly);
  const cur = settings.money?.currency || "BDT";
  const tierTag = usedSmart ? " <i>[3.8 Flash]</i>" : "";

  switch (action) {
    case "money_log": {
      return renderTelegramLog(ws, settings, intent.items === undefined ? [intent] : intent.items, usedSmart);
    }
    case "money_summary":
      return {
        html: await formatMoneySummaryHtml(ws, settings, typeof intent.month === "string" ? intent.month : undefined),
      };
    case "money_afford": {
      const res = await checkAffordability(ws, settings, {
        amount: intent.amount,
        amount_minor: intent.amount_minor,
        title: typeof intent.title === "string" ? intent.title : undefined,
        month: typeof intent.month === "string" ? intent.month : undefined,
      });
      const icon = res.verdict === "comfortable" ? "✅" : res.verdict === "tight" ? "🟡" : "⚠️";
      const lines = [
        `${icon} <b>Affordability Check</b>${tierTag}`,
        escHtml(res.summary),
        ...res.tradeoffs.map((t) => `• ${escHtml(t)}`),
      ];
      return { html: lines.join("\n") };
    }
    case "money_unassigned": {
      const res = await searchTransactions(ws, { unassigned_only: true, limit: 25 });
      if (res.count === 0) return { html: "All transactions have an account assigned! Nothing unassigned." };
      const lines = [
        `<b>Unassigned Transactions (${res.count})</b> — total ${escHtml(formatMinor(res.total_minor, cur))}`,
        ...res.transactions.map(
          (t) =>
            `• <code>${escHtml(t.id)}</code> ${escHtml(t.occurred_on)} · <b>${escHtml(formatMinor(t.amount_minor, t.currency))}</b> · ${escHtml(t.merchant || t.category)}${t.note ? ` (${escHtml(t.note)})` : ""}`,
        ),
        "",
        "<i>Reply with which account each one used (e.g. 'TX-0001 was bKash, TX-0002 was Cash').</i>",
      ];
      return { html: lines.join("\n") };
    }
    case "money_assign": {
      const res = await assignTransactionAccounts(ws, settings, intent.assignments, "telegram");
      const lines = [`<b>Assigned ${res.updated.length} transaction(s)</b>`];
      for (const t of res.updated) {
        lines.push(
          `• <code>${escHtml(t.id)}</code> -> <b>${escHtml(t.account_name)}</b> (${escHtml(formatMinor(t.amount_minor, t.currency))})`,
        );
      }
      for (const e of res.errors) lines.push(`⚠ ${escHtml(String(e.id ?? ""))}: ${escHtml(String(e.error ?? ""))}`);
      return { html: lines.join("\n") };
    }
    case "money_plan": {
      const res = await savePlannedExpense(
        ws,
        settings,
        intent as Parameters<typeof savePlannedExpense>[2],
        "telegram",
      );
      const p = res.planned;
      const lines = [
        `<b>Planned expense saved</b> [<code>${escHtml(p.id)}</code>]${tierTag}`,
        `• ${escHtml(p.title)} — ~<b>${escHtml(formatMinor(p.estimated_minor, p.currency))}</b> (${escHtml(p.due_date ?? (p.target_month ? `${p.target_month}, date TBD` : "undated"))})`,
      ];
      if (res.emi_created) lines.push(`• Split across ${res.emi_created.length} monthly EMI installments.`);
      if (res.task_id) lines.push(`• Linked Personal task: <code>${escHtml(res.task_id)}</code>`);
      return { html: lines.join("\n") };
    }
    case "money_pay_planned": {
      const res = await completePlannedExpense(
        ws,
        settings,
        String(intent.target_id ?? intent.id ?? ""),
        intent,
        "telegram",
      );
      if (!res.transaction_id) {
        return { html: `<b>${escHtml(res.planned.title)}</b>: no additional payment was posted.` };
      }
      return {
        html: `<b>Paid planned expense:</b> ${escHtml(res.planned.title)} (${escHtml(formatMinor(res.planned.paid_minor, res.planned.currency))}) [<code>${escHtml(res.transaction_id)}</code>]${res.closed_task_id ? ` · closed ${escHtml(res.closed_task_id)}` : ""}`,
        buttons: [[{ text: "↩ Undo", callback_data: `tx:undo:${res.transaction_id}` }]],
      };
    }
    case "money_bill": {
      const b = await saveBill(ws, settings, intent as Parameters<typeof saveBill>[2], "telegram");
      return {
        html: `<b>Saved bill:</b> ${escHtml(b.name)} (${escHtml(formatMinor(b.expected_amount_minor, b.currency))}) · Hard: ${escHtml(b.next_due_date)}${b.next_soft_due_date ? ` · Soft: ${escHtml(b.next_soft_due_date)}` : ""} [<code>${escHtml(b.id)}</code>]`,
      };
    }
    case "money_pay_bill": {
      const res = await payBill(ws, settings, String(intent.target_id ?? intent.id ?? ""), intent, "telegram");
      return {
        html: `<b>Paid bill:</b> ${escHtml(res.bill.name)} · Next hard deadline: ${escHtml(res.bill.next_due_date)}${res.bill.next_soft_due_date ? ` (soft ${escHtml(res.bill.next_soft_due_date)})` : ""}`,
        ...(res.transaction_id
          ? { buttons: [[{ text: "↩ Undo", callback_data: `tx:undo:${res.transaction_id}` }]] }
          : {}),
      };
    }
    case "money_iou": {
      const res = await recordIou(ws, settings, intent as Parameters<typeof recordIou>[2], "telegram");
      return {
        html: `<b>Recorded IOU:</b> ${res.iou.direction === "owed_to_me" ? `${escHtml(res.iou.person)} owes you` : `You owe ${escHtml(res.iou.person)}`} <b>${escHtml(formatMinor(res.iou.principal_minor, res.iou.currency))}</b> [<code>${escHtml(res.iou.id)}</code>]`,
      };
    }
    case "money_settle_iou": {
      const ref = String(intent.target_id ?? intent.id ?? intent.person ?? "");
      const res = await settleIou(ws, settings, ref, intent, "telegram");
      return {
        html: `<b>Updated IOU with ${escHtml(res.iou.person)}:</b> ${escHtml(res.iou.status)} (${escHtml(formatMinor(res.iou.remaining_minor, res.iou.currency))} remaining)`,
        ...(res.transaction_id
          ? { buttons: [[{ text: "↩ Undo", callback_data: `tx:undo:${res.transaction_id}` }]] }
          : {}),
      };
    }
    case "money_goal": {
      const mode = String(intent.mode ?? "contribute");
      if (mode === "monthly_target") {
        const res = await setMonthlySavingsTarget(ws, settings, intent, "telegram");
        return {
          html: `<b>Monthly savings target updated:</b> ${escHtml(res.month)} -> <b>${escHtml(formatMinor(res.target_minor, cur))}</b>`,
        };
      }
      if (mode === "create") {
        const g = await saveSavingsGoal(ws, settings, intent as Parameters<typeof saveSavingsGoal>[2], "telegram");
        return {
          html: `<b>Savings goal created:</b> ${escHtml(g.name)} (${escHtml(formatMinor(g.saved_minor, g.currency))} / ${escHtml(formatMinor(g.target_minor, g.currency))}) [<code>${escHtml(g.id)}</code>]`,
        };
      }
      const res = await contributeToSavingsGoal(
        ws,
        settings,
        String(intent.goal ?? intent.name ?? intent.target_id ?? ""),
        intent,
        "telegram",
      );
      return {
        html: `<b>Saved toward ${escHtml(res.goal.name)}:</b> ${escHtml(formatMinor(res.goal.saved_minor, res.goal.currency))} / ${escHtml(formatMinor(res.goal.target_minor, res.goal.currency))} (${res.goal.pct}%${res.goal.planned_eta_month ? ` · ETA ${res.goal.planned_eta_month}` : ""})`,
      };
    }
    case "money_reconcile": {
      const res = await reconcileAccount(ws, settings, String(intent.account ?? ""), intent, "telegram");
      return {
        html: `<b>Reconciled ${escHtml(res.account.name)}:</b> now <b>${escHtml(formatMinor(res.account.balance_minor, res.account.currency))}</b> (adjustment ${escHtml(formatMinor(res.delta_minor, res.account.currency))})`,
      };
    }
    case "money_budget": {
      const res = await setBudget(ws, settings, intent as Parameters<typeof setBudget>[2], "telegram");
      return {
        html: `<b>Budget updated:</b> ${escHtml(res.category)} -> ${escHtml(formatMinor(res.limit_minor, cur))}/mo`,
      };
    }
    case "money_forecast": {
      const list = await getCashflowForecast(ws, settings, Math.trunc(Number(intent.months)) || 3);
      const lines = [`<b>Cashflow Forecast</b>${tierTag}`];
      for (const f of list) {
        lines.push(
          `• <b>${escHtml(f.month)}:</b> Income ${escHtml(formatMinor(f.expected_income_minor, cur))} − Bills ${escHtml(formatMinor(f.bills_minor, cur))} − Planned ${escHtml(formatMinor(f.planned_minor, cur))} − Savings ${escHtml(formatMinor(f.savings_target_minor, cur))} = <b>${escHtml(formatMinor(f.projected_free_minor, cur))}</b>`,
        );
      }
      return { html: lines.join("\n") };
    }
    default:
      return { html: "Could not handle that money command." };
  }
}

// All fields are ASCII, so the Telegram byte cap is also a character cap.
const MONTH_CLOSE = /^pe:(roll|drop):(PE-\d+):([1-9]\d*):(planned|partial):(\d{4}-\d{2}):(\d{4}-\d{2})$/;

/** Handles money-specific Telegram inline button callbacks (`tx:undo:`, `bill:*:`, `pe:*:`) with cycle replay protection. */
export async function handleMoneyCallback(ws: Db, settings: Settings, data: string): Promise<string | null> {
  ws = moneyDb(ws, settings, true);
  if (data.startsWith("tx:undo:")) {
    const id = data.slice("tx:undo:".length);
    const res = await deleteTransaction(ws, id, "telegram");
    return `Undid ${res.deleted.id}${res.reversed.length ? ` (${res.reversed.join(", ")})` : ""}`;
  }
  if (data.startsWith("bill:pay:")) {
    const [, , id, expectedDue] = data.split(":");
    if (!id) return null;
    const res = await payBill(ws, settings, id, { expected_due_date: expectedDue || undefined }, "telegram");
    return res.already_handled ? "Already handled" : `Paid ${res.bill.name} · next due ${res.bill.next_due_date}`;
  }
  if (data.startsWith("bill:snooze:")) {
    const [, , id, expectedDue] = data.split(":");
    if (!id) return null;
    const res = await snoozeBill(ws, settings, id, 2, "telegram", expectedDue || undefined);
    if (res.already_handled) return "Already handled";
    return `Snoozed ${res.bill.name} reminder until ${res.deferUntil ?? res.bill.next_soft_due_date} (due ${res.bill.next_due_date})`;
  }
  if (data.startsWith("bill:skip:")) {
    const [, , id, expectedDue] = data.split(":");
    if (!id) return null;
    const res = await payBill(
      ws,
      settings,
      id,
      { skip: true, expected_due_date: expectedDue || undefined },
      "telegram",
    );
    return res.already_handled ? "Already handled" : `Skipped ${res.bill.name} -> next due ${res.bill.next_due_date}`;
  }
  if (data.startsWith("pe:roll:") || data.startsWith("pe:drop:")) {
    const stale = "Already handled or expired. Check your planned expenses.";
    const [, action, id, rev, status, from, to] = MONTH_CLOSE.exec(data) ?? [];
    const revision = Number(rev);
    if (
      data.length > 64 ||
      !id ||
      !Number.isSafeInteger(revision) ||
      !from ||
      !to ||
      (status !== "planned" && status !== "partial") ||
      (action !== "roll" && action !== "drop")
    )
      return stale;
    try {
      const title = await applyMonthClose(ws, settings.user.timezone || "UTC", action, {
        id,
        revision,
        status,
        from,
        to,
      });
      if (title === null) return stale;
      return action === "roll" ? `Moved ${title} to ${to}` : `Cancelled planned spend: ${title}`;
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) return stale;
      throw err;
    }
  }
  return null;
}

/**
 * Proactive money cron checks (morning & evening scheduled times).
 * Every DB read and Telegram send is accounted against `budget` and releases its dedup key on failure.
 */
export async function processMoneyCronAlerts(
  ws: Db,
  env: Env,
  chatId: string,
  settings: Settings,
  phase: "morning" | "evening",
  dedupDay: string,
  existingDedupKeys: Set<string>,
  budget?: SubrequestBudget,
): Promise<void> {
  ws = moneyDb(ws, settings);
  const cfg = settings.notifications;
  const cur = settings.money?.currency || "BDT";

  const claim = async (key: string): Promise<boolean> => {
    if (existingDedupKeys.has(key)) return false;
    spendBudget(budget, 1);
    const res = await ws.all(
      "INSERT OR IGNORE INTO notification_log (dedup_key, sent_at) VALUES (?, ?) RETURNING dedup_key",
      [key, now()],
    );
    return res.length > 0;
  };
  const release = async (key: string): Promise<void> => {
    await ws.run("DELETE FROM notification_log WHERE dedup_key = ?", [key]).catch(() => undefined);
  };

  if (phase === "morning" && budgetLeft(budget) >= 4) {
    // 1. Bill soft & hard deadline alerts (pre-check dedup BEFORE hitting DB!)
    const billsKey = `money:bills:${dedupDay}`;
    if (cfg.money_bill_alerts && !existingDedupKeys.has(billsKey)) {
      spendBudget(budget, 1);
      const bills = await listBills(ws, settings, { digestOnly: true });
      const urgent = bills.filter((b) => b.urgency !== "ok");
      if (urgent.length > 0 && (await claim(billsKey))) {
        try {
          const rank = { overdue: 0, hard_due: 1, soft_due: 2, soon: 3, ok: 4 };
          urgent.sort(
            (a, b) =>
              rank[a.urgency] - rank[b.urgency] ||
              a.next_due_date.localeCompare(b.next_due_date) ||
              a.id.localeCompare(b.id),
          );
          const visible = urgent.slice(0, 6);
          const lines = ["<b>Bill Deadlines</b>"];
          if (urgent.length > visible.length) lines.push(`Showing ${visible.length} of ${urgent.length} bills`);
          const buttons: InlineButton[][] = [];
          for (const b of visible) {
            const label =
              b.urgency === "overdue"
                ? "🔴 OVERDUE"
                : b.urgency === "hard_due"
                  ? "🔴 HARD DEADLINE TODAY"
                  : b.urgency === "soft_due"
                    ? "🟠 Soft deadline warning"
                    : "🟡 Due soon";
            // Six heavily escaped names must still fit Telegram's HTML message budget.
            const name = escHtml(b.name);
            const displayName = name.length > 500 ? `${escHtml(Array.from(b.name).slice(0, 96).join(""))}…` : name;
            lines.push(
              `${label}: <b>${displayName}</b> — ${escHtml(formatMinor(b.expected_amount_minor, cur))} (hard: ${escHtml(b.next_due_date)})`,
            );
            if (buttons.length < 3) {
              const row: InlineButton[] = [];
              if (canOneTapPayBill(b)) {
                row.push({
                  text: `✓ Paid ${b.name.slice(0, 16)}`,
                  callback_data: `bill:pay:${b.id}:${b.next_due_date}`,
                });
              }
              row.push({ text: "Snooze 2d", callback_data: `bill:snooze:${b.id}:${b.next_due_date}` });
              row.push({ text: "Skip", callback_data: `bill:skip:${b.id}:${b.next_due_date}` });
              buttons.push(row);
            }
          }
          spendBudget(budget, 1);
          await sendTelegram(env, chatId, lines.join("\n"), buttons);
        } catch (err) {
          await release(billsKey);
          throw err;
        }
      }
    }

    // 2. Month-End Close & Planned-Expense Rollover (day 1 of new month; only 2 subrequests for summaries!)
    if (cfg.money_weekly_digest && dedupDay.endsWith("-01") && budgetLeft(budget) >= 4) {
      const prevMonth = addMonths(monthOf(dedupDay), -1);
      const key = `money:month_close:${prevMonth}`;
      if (await claim(key)) {
        try {
          spendBudget(budget, 2);
          const [prevSummary, curSummary] = await Promise.all([
            getMoneySummary(ws, settings, { month: prevMonth }),
            getMoneySummary(ws, settings, { month: monthOf(dedupDay) }),
          ]);
          const pg = prevSummary.guardrails;
          const lines = [
            `<b>Month-End Review (${escHtml(prevMonth)})</b>`,
            `• Income: +${escHtml(formatMinor(pg.month_income_minor, cur))}`,
            `• Spent: −${escHtml(formatMinor(pg.month_expense_minor, cur))}`,
            `• Saved: <b>${escHtml(formatMinor(pg.saved_this_month_minor, cur))}</b> / ${escHtml(formatMinor(pg.monthly_savings_target_minor, cur))}`,
          ];
          if (prevSummary.goals[0]) {
            const g0 = prevSummary.goals[0];
            lines.push(
              `• Goal (${escHtml(g0.name)}): ${escHtml(formatMinor(g0.saved_minor, cur))} / ${escHtml(formatMinor(g0.target_minor, cur))} (${g0.pct}%)`,
            );
          }
          const buttons: InlineButton[][] = [];
          const unfinished = curSummary.previous_month_unfinished_planned;
          if (unfinished.length > 0) {
            const to = monthOf(dedupDay);
            lines.push("", "<b>Unfinished planned spends:</b>");
            for (const p of unfinished.slice(0, 4)) {
              const from = p.target_month;
              if (!from) continue;
              lines.push(`• ${escHtml(from)} · ${escHtml(p.title)} (~${escHtml(formatMinor(p.remaining_minor, cur))})`);
              const occurrence = `${p.id}:${p.revision}:${p.status}:${from}:${to}`;
              const roll = `pe:roll:${occurrence}`;
              if (roll.length > 64 || !MONTH_CLOSE.test(roll) || !Number.isSafeInteger(p.revision)) continue;
              buttons.push([
                { text: `Roll ${p.title.slice(0, 14)} -> ${to}`, callback_data: roll },
                { text: "Drop", callback_data: `pe:drop:${occurrence}` },
              ]);
            }
          }
          spendBudget(budget, 1);
          await sendTelegram(env, chatId, lines.join("\n"), buttons.length ? buttons : undefined);
        } catch (err) {
          await release(key);
          throw err;
        }
      }
    }
  }

  if (phase === "evening" && budgetLeft(budget) >= 5) {
    // 3. Weekly Money Reflection (unconditional return on weekly day so minute :01 never falls through to pace alerts!)
    const wd = new Date(`${dedupDay}T12:00:00Z`).getUTCDay();
    if (cfg.money_weekly_digest && wd === (cfg.money_weekly_day ?? 5)) {
      const key = `money:weekly:${dedupDay}`;
      if (await claim(key)) {
        try {
          spendBudget(budget, 2);
          const html = await formatMoneySummaryHtml(ws, settings);
          await sendTelegram(env, chatId, `<b>Weekly Money Reflection</b>\n\n${html}`);
        } catch (err) {
          await release(key);
          throw err;
        }
      }
      return;
    }

    // 4. Pace & Savings-Risk Warning (exact logical-day 3-day cooldown checked via existingDedupKeys — zero jitter drift & saves 1 subrequest!)
    const checkKey = `money:pace_chk:${dedupDay}`;
    const paceKey = `money:pace:${dedupDay}`;
    const inCooldown =
      existingDedupKeys.has(paceKey) ||
      existingDedupKeys.has(`money:pace:${addCalendarDays(dedupDay, -1)}`) ||
      existingDedupKeys.has(`money:pace:${addCalendarDays(dedupDay, -2)}`);
    if (cfg.money_pace_alerts && !inCooldown && !existingDedupKeys.has(checkKey)) {
      if (await claim(checkKey)) {
        try {
          spendBudget(budget, 1);
          const s = await getMoneySummary(ws, settings);
          const g = s.guardrails;
          if (g.status === "at_risk" || (g.projected_savings_breach_date && g.monthly_savings_target_minor > 0)) {
            if (await claim(paceKey)) {
              try {
                const lines = [
                  `⚠️ <b>Spending Pace Warning (${escHtml(g.month)})</b>`,
                  ...g.explanations.map((e) => `• ${escHtml(e)}`),
                ];
                spendBudget(budget, 1);
                await sendTelegram(env, chatId, lines.join("\n"));
              } catch (err) {
                await release(paceKey);
                throw err;
              }
            }
          }
        } catch (err) {
          await release(checkKey);
          throw err;
        }
      }
    }
  }
}

export { str };
