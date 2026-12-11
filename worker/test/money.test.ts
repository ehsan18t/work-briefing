import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Settings } from "../../shared/types.ts";
import { sha256 } from "../src/crypto.ts";
import { Db, DbError, type Row, type Stmt } from "../src/db.ts";
import worker from "../src/index.ts";
import { migrations } from "../src/migrations.gen.ts";
import {
  archiveAccount,
  assignTransactionAccounts,
  deleteTransaction,
  editTransaction,
  exportTransactionsCsv,
  listAccounts,
  logTransaction,
  reconcileAccount,
  saveAccount,
  searchTransactions,
} from "../src/money.ts";
import { buildPostLogPulse, checkAffordability, getCashflowForecast, getMoneySummary } from "../src/money_guard.ts";
import { PUBLIC_SPLIT_FIELDS, PUBLIC_TRANSACTION_FIELDS, projectTransaction } from "../src/money_input.ts";
import { callMoneyTool } from "../src/money_mcp.ts";
import {
  cancelPlannedExpense,
  completePlannedExpense,
  computeBillUrgency,
  contributeToSavingsGoal,
  listBills,
  listIous,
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
} from "../src/money_plan.ts";
import { isLedgerReplay } from "../src/money_receipts.ts";
import { executeMoneyIntent, handleMoneyCallback, handleQuickSpendCommand } from "../src/money_telegram.ts";
import { DEFAULTS } from "../src/settings.ts";
import {
  armAiCapture,
  armSmartCapture,
  consumeAiCapture,
  consumeSmartCapture,
  disarmAiCapture,
  isAiCaptureArmed,
  pickTelegramPhotoFileId,
} from "../src/telegram.ts";

function workspace(seedV12?: (db: DatabaseSync) => void): { db: Db; sql: DatabaseSync; settings: Settings } {
  const sql = new DatabaseSync(":memory:");
  for (const m of migrations.workspace) {
    if (m.version === 13) seedV12?.(sql);
    for (const s of m.statements) sql.exec(s);
  }
  const runStmt = (q: string, args: readonly unknown[] = []): Row[] => {
    const stmt = sql.prepare(q);
    if (stmt.columns().length) return stmt.all(...(args as (string | number | null)[])) as Row[];
    stmt.run(...(args as (string | number | null)[]));
    return [];
  };
  const db = {
    all: async (q: string, args?: readonly unknown[]) => {
      await Promise.resolve();
      return runStmt(q, args);
    },
    one: async (q: string, args?: readonly unknown[]) => {
      await Promise.resolve();
      return runStmt(q, args)[0];
    },
    run: async (q: string, args?: readonly unknown[]) => {
      await Promise.resolve();
      runStmt(q, args);
    },
    many: async (stmts: readonly Stmt[]) => {
      await Promise.resolve();
      return stmts.map((s) => runStmt(s.sql, s.args));
    },
    tx: async (stmts: readonly Stmt[], guard?: Stmt) => {
      await Promise.resolve();
      sql.exec("BEGIN IMMEDIATE");
      try {
        if (guard) {
          const check = runStmt(`SELECT CASE WHEN (${guard.sql}) THEN 1 ELSE 0 END AS ok`, guard.args);
          if (!check[0]?.ok) throw new DbError("guard failed", true);
        }
        const out = stmts.map((s) => runStmt(s.sql, s.args));
        sql.exec("COMMIT");
        return out;
      } catch (err) {
        sql.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as Db;

  const settings: Settings = {
    ...structuredClone(DEFAULTS),
    user: { ...DEFAULTS.user, timezone: "Asia/Dhaka" },
    money: {
      currency: "BDT",
      default_monthly_savings_minor: 1_000_000, // 10,000 BDT
      early_salary_day: 18,
      cycle_start_day: 1,
    },
  };
  sql
    .prepare("INSERT INTO settings (id, version, data_json, updated_at) VALUES (1, 1, ?, '2026-12-01T00:00:00Z')")
    .run(JSON.stringify(settings));
  return { db, sql, settings };
}

test("Day-1 opening balances, locations, unassigned queue, and batch account assignment", async () => {
  const { db, settings } = workspace();
  await saveAccount(db, settings, { name: "City Bank", type: "bank", opening_balance: 50000, aliases: ["city"] });
  await saveAccount(db, settings, { name: "bKash", type: "mfs", opening_balance: 10000 });
  await saveAccount(db, settings, { name: "Cash", type: "cash", opening_balance: 5000 });

  // Pre-existing IOU does not reduce current cash
  await recordIou(db, settings, { person: "Rafi", direction: "owed_to_me", amount: 3000, is_preexisting: true });

  // Log an unassigned expense (account omitted) + a cash expense
  const u1 = await logTransaction(db, settings, {
    kind: "expense",
    amount: 3000,
    category: "Shopping",
    merchant: "Bata",
    occurred_on: "2026-12-05",
  });
  assert.equal(u1.transaction.account_id, null);
  assert.equal(u1.transaction.account_name, "Unassigned");

  await logTransaction(db, settings, {
    kind: "expense",
    amount: 500,
    account: "Cash",
    category: "Food & Dining",
    merchant: "Lunch",
    occurred_on: "2026-12-05",
  });

  const s1 = await getMoneySummary(db, settings, { month: "2026-12" });
  // Opening balances do not count as income!
  assert.equal(s1.guardrails.month_income_minor, 0);
  // Both expenses count toward month spending immediately
  assert.equal(s1.guardrails.month_expense_minor, 350_000);
  // Liquid accounts: Bank 50k + bKash 10k + Cash 4.5k = 64.5k; unassigned 3k deducted in Safe-to-Spend!
  assert.equal(s1.locations.bank_minor, 5_000_000);
  assert.equal(s1.locations.mfs_minor, 1_000_000);
  assert.equal(s1.locations.cash_minor, 450_000);
  assert.equal(s1.locations.unassigned_count, 1);
  assert.equal(s1.locations.unassigned_outflow_minor, 300_000);
  // Safe to spend = 64,500 - 3,000 (unassigned) - 10,000 (monthly savings) = 51,500 (unpaid Rafi 3k NEVER added!)
  assert.equal(s1.guardrails.safe_to_spend_minor, 5_150_000);

  // Query unassigned & batch-assign to bKash
  const unassigned = await searchTransactions(db, { unassigned_only: true });
  assert.equal(unassigned.count, 1);
  const assigned = await assignTransactionAccounts(db, settings, [{ id: u1.transaction.id, account: "bKash" }]);
  assert.equal(assigned.updated.length, 1);
  assert.equal(assigned.updated[0]?.account_name, "bKash");

  const s2 = await getMoneySummary(db, settings, { month: "2026-12" });
  assert.equal(s2.locations.mfs_minor, 700_000); // bKash dropped from 10k -> 7k
  assert.equal(s2.locations.unassigned_count, 0);
  // Safe-to-spend stays identical (51,500)!
  assert.equal(s2.guardrails.safe_to_spend_minor, 5_150_000);
});

test("ATM withdrawal (auto-targeting Cash), bKash cash-out with fee, credit card bill transfer, and reconciliation", async () => {
  const { db, settings } = workspace();
  await saveAccount(db, settings, { name: "City Bank", type: "bank", opening_balance: 40000 });
  await saveAccount(db, settings, { name: "bKash", type: "mfs", opening_balance: 10000 });
  await saveAccount(db, settings, { name: "Cash", type: "cash", opening_balance: 1000 });
  const card = await saveAccount(db, settings, { name: "EBL Visa", type: "credit_card", opening_balance: 0 });

  // ATM withdrawal: omit to_account -> auto-targets Cash!
  await logTransaction(db, settings, {
    kind: "transfer",
    amount: 10000,
    account: "City Bank",
    note: "ATM withdrawal",
    occurred_on: "2026-12-06",
  });
  // bKash cash-out with 92.50 fee
  await logTransaction(db, settings, {
    kind: "transfer",
    amount: 5000,
    fee: 92.5,
    account: "bKash",
    to_account: "Cash",
    note: "bKash cash out",
    occurred_on: "2026-12-06",
  });
  // Spend 2,000 on Credit Card, then pay card bill from City Bank (must NOT double-count as 4,000 spend!)
  await logTransaction(db, settings, {
    kind: "expense",
    amount: 2000,
    account: card.id,
    category: "Shopping",
    merchant: "Daraz",
    occurred_on: "2026-12-06",
  });
  const cardBill = await saveBill(db, settings, {
    name: "EBL Visa Bill",
    amount: 2000,
    due_day: 25,
    soft_due_day: 20,
    account: "City Bank",
    pay_to_account: card.id,
  });
  await payBill(db, settings, cardBill.id, { amount: 2000, occurred_on: "2026-12-06" });

  const s = await getMoneySummary(db, settings, { month: "2026-12" });
  // City Bank: 40k - 10k (ATM) - 2k (card bill) = 28k
  assert.equal(s.locations.bank_minor, 2_800_000);
  // bKash: 10k - 5k - 92.50 fee = 4,907.50
  assert.equal(s.locations.mfs_minor, 490_750);
  // Cash: 1k + 10k + 5k = 16k
  assert.equal(s.locations.cash_minor, 1_600_000);
  // Credit card paid back to 0!
  assert.equal(s.guardrails.credit_card_debt_minor, 0);
  // Total month expense = 2,000 (Daraz) + 92.50 (cash-out fee) = 2,092.50 (NOT 4,092.50!)
  assert.equal(s.guardrails.month_expense_minor, 209_250);

  // Reconcile Cash from 16,000 -> 15,750
  const rec = await reconcileAccount(db, settings, "Cash", { actual_balance: 15750 });
  assert.equal(rec.delta_minor, -25_000);
  assert.equal(rec.account.balance_minor, 1_575_000);
});

test("Early salary auto-assigns to next budget_month and is ring-fenced out of current Safe-to-Spend", async () => {
  const { db, settings } = workspace();
  await saveAccount(db, settings, { name: "City Bank", type: "bank", opening_balance: 20000 });

  const sal = await logTransaction(db, settings, {
    kind: "income",
    amount: 90000,
    account: "City Bank",
    category: "Salary",
    merchant: "Sazim",
    occurred_on: "2026-12-22", // >= early_salary_day (18)
  });
  assert.equal(sal.transaction.budget_month, "2027-01");

  // Bank balance increases right away (110k), but December Safe-to-Spend ring-fences that 90k!
  const dec = await getMoneySummary(db, settings, { month: "2026-12" });
  assert.equal(dec.locations.bank_minor, 11_000_000);
  assert.equal(dec.guardrails.month_income_minor, 0);
  assert.equal(dec.guardrails.early_salary_ringfenced_minor, 9_000_000);
  // Dec Safe-to-Spend = 110k - 90k (ring-fenced) - 10k (Dec savings) = 10k!
  assert.equal(dec.guardrails.safe_to_spend_minor, 1_000_000);

  // In January 2027, that 90k shows as January income and unlocks automatically!
  const jan = await getMoneySummary(db, settings, { month: "2027-01" });
  assert.equal(jan.guardrails.month_income_minor, 9_000_000);
  assert.equal(jan.guardrails.early_salary_ringfenced_minor, 0);
  assert.equal(jan.guardrails.safe_to_spend_minor, 10_000_000); // 110k - 10k Jan savings
});

test("Split bill, partial repayment, clean Undo, and 100k savings goal (transfer + earmark without double-count)", async () => {
  const { db, settings } = workspace();
  await saveAccount(db, settings, { name: "City Bank", type: "bank", opening_balance: 50000 });
  const savAcc = await saveAccount(db, settings, { name: "DPS Savings", type: "savings", opening_balance: 0 });

  // Split 3,600 dinner 3 ways (you + Rafi + Tanvir)
  const split = await logTransaction(db, settings, {
    kind: "expense",
    amount: 3600,
    account: "City Bank",
    category: "Food & Dining",
    merchant: "Kacchi Bhai",
    split_with: [{ person: "Rafi" }, { person: "Tanvir" }],
    occurred_on: "2026-12-08",
  });
  assert.equal(split.transaction.amount_minor, 120_000); // Only your 1,200 counts as Food!
  assert.equal(split.created_ious?.length, 2);

  // City Bank dropped by full 3,600 -> 46,400
  let accs = await listAccounts(db);
  assert.equal(accs.find((a) => a.name === "City Bank")?.balance_minor, 4_640_000);

  // Rafi repays 700 (partial)
  const settle = await settleIou(db, settings, "Rafi", {
    amount: 700,
    account: "City Bank",
    occurred_on: "2026-12-09",
  });
  assert.equal(settle.iou.status, "partial");
  assert.equal(settle.iou.remaining_minor, 50_000);

  // Undo Rafi's repayment -> IOU restores to 1,200 open!
  assert.ok(settle.transaction_id);
  await deleteTransaction(db, settle.transaction_id);
  const { people } = await listIous(db, { person: "Rafi" });
  assert.equal(people[0]?.owed_to_me_minor, 120_000);

  // 100k savings goal: 20k already saved, earmark 5k inside City Bank + transfer 5k to DPS Savings = 10k this month!
  const goal = await saveSavingsGoal(db, settings, {
    name: "Save 100k",
    target: 100000,
    opening_saved: 20000,
    linked_account: savAcc.id,
  });
  await contributeToSavingsGoal(db, settings, goal.id, {
    amount: 5000,
    kind: "earmark",
    account: "City Bank",
    month: "2026-12",
  });
  await contributeToSavingsGoal(db, settings, goal.id, {
    amount: 5000,
    kind: "transfer",
    from_account: "City Bank",
    to_account: savAcc.id,
    month: "2026-12",
  });

  const s = await getMoneySummary(db, settings, { month: "2026-12" });
  // Goal progress: 20k + 5k + 5k = 30k / 100k (30%), 70k remaining -> 7 months at 10k/mo!
  assert.equal(s.goals[0]?.saved_minor, 3_000_000);
  assert.equal(s.goals[0]?.pct, 30);
  assert.equal(s.goals[0]?.planned_eta_months, 7);
  // Monthly savings target (10k) is 100% met -> remaining_savings_target_minor = 0!
  assert.equal(s.guardrails.saved_this_month_minor, 1_000_000);
  assert.equal(s.guardrails.remaining_savings_target_minor, 0);
  assert.equal(s.guardrails.earmarked_liquid_minor, 500_000);
  // City Bank has 46,400 - 5,000 (transfer) = 41,400; minus 5,000 earmarked = 36,400 Safe-to-Spend (zero double-count!)
  assert.equal(s.guardrails.safe_to_spend_minor, 3_640_000);

  // Override monthly savings target for 2027-01 to 5,000
  await setMonthlySavingsTarget(db, settings, { month: "2027-01", target: 5000 });
  const forecast = await getCashflowForecast(db, settings, 2);
  assert.equal(forecast.length, 2);
  accs = await listAccounts(db);
  assert.equal(accs.find((a) => a.id === savAcc.id)?.balance_minor, 500_000);
});

test("Bills soft & hard deadlines, planned TBD expenses + linked task auto-close, affordability & MCP/Telegram helpers", async () => {
  const { db, settings } = workspace();
  await saveAccount(db, settings, { name: "City Bank", type: "bank", opening_balance: 30000 });
  await setBudget(db, settings, { category: "Food & Dining", limit: 8000 });

  // Soft deadline vs hard deadline urgency logic
  assert.equal(computeBillUrgency("2026-12-04", "2026-12-10", "2026-12-05", 2, "active"), "ok");
  assert.equal(computeBillUrgency("2026-12-05", "2026-12-10", "2026-12-05", 2, "active"), "soft_due");
  assert.equal(computeBillUrgency("2026-12-10", "2026-12-10", "2026-12-05", 2, "active"), "hard_due");
  assert.equal(computeBillUrgency("2026-12-11", "2026-12-10", "2026-12-05", 2, "active"), "overdue");

  // Planned expense with date TBD + linked Personal task
  const planned = await savePlannedExpense(db, settings, {
    title: "Car servicing",
    amount: 15000,
    category: "Transport",
    target_month: "2026-12",
    create_task: true,
  });
  assert.ok(planned.task_id?.startsWith("T-"));

  // Check affordability before paying: 30k liquid - 15k planned - 10k savings = 5k safe -> buying 8k cuts savings!
  const aff = await checkAffordability(db, settings, { amount: 8000, title: "Headphones", month: "2026-12" });
  assert.equal(aff.verdict, "cuts_savings");
  assert.equal(aff.savings_remaining_after_minor, 700_000); // 10k - 3k shortfall = 7k

  // Mark planned expense paid -> closes linked Personal task automatically!
  const done = await completePlannedExpense(db, settings, planned.planned.id, {
    amount: 14000,
    account: "City Bank",
    occurred_on: "2026-12-10",
  });
  assert.equal(done.variance_minor, -100_000); // saved 1,000 vs estimate
  assert.equal(done.closed_task_id, planned.task_id);
  const taskRow = await db.one("SELECT status FROM tasks WHERE id = ?", [planned.task_id ?? ""]);
  assert.equal(taskRow?.status, "completed");

  // Past-month planned expense rolls over cleanly
  await savePlannedExpense(db, settings, { title: "Dentist", amount: 4000, target_month: "2026-11" });
  const rolled = await rolloverPlannedExpenses(db, settings, { to_month: "2026-12" });
  assert.equal(rolled.moved.length, 1);
  assert.equal(rolled.moved[0]?.target_month, "2026-12");

  // Telegram quick /spend + Undo callback + /smart arming + MCP tool dispatch + CSV export
  const qSpend = await handleQuickSpendCommand(db, settings, "450 lunch City");
  assert.ok(qSpend.html.includes("450 BDT"));
  const undoCb = qSpend.buttons?.[0]?.[0]?.callback_data ?? "";
  assert.ok(undoCb.startsWith("tx:undo:"));
  const undoneMsg = await handleMoneyCallback(db, settings, undoCb);
  assert.ok(undoneMsg?.startsWith("Undid TX-"));

  await armSmartCapture(db, 1000);
  assert.equal(await consumeSmartCapture(db, 2000), true);
  assert.equal(await consumeSmartCapture(db, 2000), false);
  await armSmartCapture(db, 1000);
  await disarmAiCapture(db);
  assert.equal(await consumeSmartCapture(db, 2000), false);

  const mcpSum = (await callMoneyTool(db, "get_money_summary", { month: "2026-12" })) as { currency: string };
  assert.equal(mcpSum.currency, "BDT");

  const csv = await exportTransactionsCsv(db);
  assert.ok(csv.startsWith("id,occurred_on,budget_month,kind,amount,fee,currency"));
});

test("Audit regressions: credit card debt in Safe-to-Spend, order-independent refunds, savings earmark floor & transfer checks", async () => {
  const { db, settings } = workspace();
  await saveAccount(db, settings, { name: "City Bank", type: "bank", opening_balance: 50000 });
  const card = await saveAccount(db, settings, { name: "EBL Visa", type: "credit_card", opening_balance: 0 });
  const dps = await saveAccount(db, settings, { name: "DPS", type: "dps_fdr", opening_balance: 0 });

  // Spend 15k on Credit Card -> Safe-to-Spend immediately drops from 40k (50k - 10k savings) to 25k!
  await logTransaction(db, settings, {
    kind: "expense",
    amount: 15000,
    account_id: card.id,
    category: "Shopping",
    merchant: "Gadget",
    occurred_on: "2026-12-03",
  });
  let s = await getMoneySummary(db, settings, { month: "2026-12" });
  assert.equal(s.guardrails.credit_card_debt_minor, 1_500_000);
  assert.equal(s.guardrails.safe_to_spend_minor, 2_500_000);

  // Adding a 15k Credit Card bill must NOT double-deduct card debt!
  await saveBill(db, settings, {
    name: "Visa Bill",
    amount: 15000,
    due_day: 25,
    account: "City Bank",
    pay_to_account: card.id,
  });
  s = await getMoneySummary(db, settings, { month: "2026-12" });
  assert.equal(s.guardrails.safe_to_spend_minor, 2_500_000);

  // Refund logged with lowercase category nets against Shopping regardless of row order!
  await logTransaction(db, settings, {
    kind: "refund",
    amount: 3000,
    account_id: card.id,
    category: "shopping",
    merchant: "Gadget",
    occurred_on: "2026-12-02",
  });
  s = await getMoneySummary(db, settings, { month: "2026-12" });
  assert.equal(s.guardrails.month_expense_minor, 1_200_000);
  assert.equal(s.expense_by_category.find((c) => c.category.toLowerCase() === "shopping")?.amount_minor, 1_200_000);

  // Earmark 6k on Goal A + unlinked 4k transfer Bank->DPS = 10k saved (remaining savings target = 0!)
  const goalA = await saveSavingsGoal(db, settings, { name: "Goal A", target: 100000 });
  await contributeToSavingsGoal(db, settings, goalA.id, {
    amount: 6000,
    kind: "earmark",
    account: "City Bank",
    month: "2026-12",
  });
  await logTransaction(db, settings, {
    kind: "transfer",
    amount: 4000,
    account: "City Bank",
    to_account: dps.id,
    occurred_on: "2026-12-04",
  });
  s = await getMoneySummary(db, settings, { month: "2026-12" });
  assert.equal(s.guardrails.saved_this_month_minor, 1_000_000);
  assert.equal(s.guardrails.remaining_savings_target_minor, 0);

  // Negative earmark exceeding available 6k must be rejected with 422!
  await assert.rejects(
    () =>
      contributeToSavingsGoal(db, settings, goalA.id, {
        amount: -7000,
        kind: "earmark",
        account: "City Bank",
        month: "2026-12",
      }),
    /Cannot withdraw/,
  );

  // Transfer savings contribution to a liquid account must be rejected with 422!
  await saveAccount(db, settings, { name: "bKash", type: "mfs", opening_balance: 0 });
  await assert.rejects(
    () =>
      contributeToSavingsGoal(db, settings, goalA.id, {
        amount: 2000,
        kind: "transfer",
        from_account: "City Bank",
        to_account: "bKash",
      }),
    /not a savings\/DPS account/,
  );
});

test("Audit regressions: op_id replay safety, bill Undo/snooze/price_jump_pct, multi-IOU ambiguity, CSV formula escaping & Telegram guards", async () => {
  const { db, settings } = workspace();
  const bank = await saveAccount(db, settings, { name: "City Bank", type: "bank", opening_balance: 80000 });

  // Bill with fixed 1,000 + soft deadline day 5, hard deadline day 20
  const bill = await saveBill(db, settings, {
    name: "Internet",
    amount: 1000,
    due_day: 20,
    soft_due_day: 5,
    next_due_date: "2026-12-20",
    account: bank.id,
  });

  // Snooze before hard deadline keeps hard deadline immutable (2026-12-20) and only shifts soft deadline!
  const { bill: snoozed } = await snoozeBill(db, settings, bill.id, 2);
  assert.equal(snoozed.next_due_date, "2026-12-20");

  // Pay bill +20% (1,200) with op_id, replay same op_id -> next_due_date advances ONCE and price_jump_pct is +20!
  const paid1 = await payBill(db, settings, bill.id, { amount: 1200, op_id: "op-bill-1", occurred_on: "2026-12-10" });
  assert.equal(paid1.bill.next_due_date, "2027-01-20");
  assert.equal(paid1.bill.price_jump_pct, 20);
  const paidReplay = await payBill(db, settings, bill.id, {
    amount: 1200,
    op_id: "op-bill-1",
    occurred_on: "2026-12-10",
  });
  assert.equal(paidReplay.bill.next_due_date, "2027-01-20");

  // Telegram stale callback replay with old due date returns "Already handled"!
  const replayMsg = await handleMoneyCallback(db, settings, `bill:pay:${bill.id}:2026-12-20`);
  assert.equal(replayMsg, "Already handled");

  // Undoing the bill payment restores next_due_date back to 2026-12-20!
  assert.ok(paid1.transaction_id);
  const undoneBill = await deleteTransaction(db, paid1.transaction_id);
  assert.ok(undoneBill.reversed.some((r) => r.includes("2026-12-20")));

  // PATCH saveBill preserves omitted fields (e.g. account_id and expected_amount_minor)
  const paused = await saveBill(db, settings, { id: bill.id, status: "paused" });
  assert.equal(paused.status, "paused");
  assert.equal(paused.expected_amount_minor, 100_000);
  assert.equal(paused.account_id, bank.id);

  // Multi-IOU ambiguity check for same person
  await recordIou(db, settings, { person: "Rahim", direction: "i_owe", amount: 2000, is_preexisting: true });
  await recordIou(db, settings, { person: "Rahim", direction: "owed_to_me", amount: 5000, is_preexisting: true });
  await assert.rejects(() => settleIou(db, settings, "Rahim", { amount: 1000 }), /Multiple open IOUs/);

  // Explicit empty rollover ids: [] must be a no-op!
  await savePlannedExpense(db, settings, { title: "Old item", amount: 1000, target_month: "2026-10" });
  const emptyRoll = await rolloverPlannedExpenses(db, settings, { ids: [], to_month: "2026-12" });
  assert.equal(emptyRoll.moved.length, 0);

  // CSV formula injection sanitization + non-transfer fee rejection + archived account rejection
  await logTransaction(db, settings, {
    kind: "expense",
    amount: 500,
    account: bank.id,
    merchant: '=HYPERLINK("https://evil.example","x")',
    occurred_on: "2026-12-10",
  });
  const csv = await exportTransactionsCsv(db);
  assert.ok(csv.includes("'=HYPERLINK"));
  await assert.rejects(
    () => logTransaction(db, settings, { kind: "expense", amount: 500, fee: 10, account: bank.id }),
    /fee is only supported on transfer/,
  );

  // Self-transfer blocked on editTransaction
  const cash = await saveAccount(db, settings, { name: "Cash", type: "cash", opening_balance: 1000 });
  const tr = await logTransaction(db, settings, {
    kind: "transfer",
    amount: 500,
    account: bank.id,
    to_account: cash.id,
  });
  await assert.rejects(
    () => editTransaction(db, settings, tr.transaction.id, { to_account: bank.id }),
    /cannot be the same/,
  );

  // Archived account rejected on new transaction
  await archiveAccount(db, cash.id, true);
  await assert.rejects(
    () => logTransaction(db, settings, { kind: "expense", amount: 100, account: cash.id }),
    /archived/,
  );

  // pickTelegramPhotoFileId selects largest pixel area even when file_size is omitted!
  const bestPhoto = pickTelegramPhotoFileId([
    { file_id: "thumb_90", width: 90, height: 90 },
    { file_id: "full_1280", width: 1280, height: 960 },
  ]);
  assert.equal(bestPhoto, "full_1280");

  // Mutually exclusive /smart and /ai arming + isAiCaptureArmed checks both
  await armSmartCapture(db, 1000);
  assert.equal(await isAiCaptureArmed(db, 2000), true);
  await armAiCapture(db, 1500);
  assert.equal(await consumeSmartCapture(db, 2000), false);
  assert.equal(await consumeAiCapture(db, 2000), true);
});

test("Round 2 audit regressions: snooze urgency, op_id full replays, credit-card savings block, goal sync, weekly bills, refunds, /spend & batch assign", async () => {
  const { db, settings } = workspace();
  const bank = await saveAccount(db, settings, { name: "City Bank", type: "bank", opening_balance: 50_000 });
  const card = await saveAccount(db, settings, { name: "Credit Card", type: "credit_card", opening_balance: 0 });
  const dps1 = await saveAccount(db, settings, { name: "DPS One", type: "dps_fdr", opening_balance: 0 });
  const dps2 = await saveAccount(db, settings, { name: "DPS Two", type: "dps_fdr", opening_balance: 0 });

  // 1. computeBillUrgency respects soft-due snooze instead of falling through to "soon"
  assert.equal(computeBillUrgency("2026-12-18", "2026-12-20", "2026-12-19", 3, "active"), "ok");
  assert.equal(computeBillUrgency("2026-12-19", "2026-12-20", "2026-12-19", 3, "active"), "soft_due");

  // 2. saveBill PATCH with due_day adjusts within existing cycle month instead of pulling future bill back
  const futureBill = await saveBill(db, settings, {
    name: "Yearly Domain",
    amount: 2000,
    cycle: "yearly",
    next_due_date: "2027-06-20",
    due_day: 20,
  });
  const patchedBill = await saveBill(db, settings, { id: futureBill.id, due_day: 22 });
  assert.equal(patchedBill.next_due_date, "2027-06-22");

  // 3. Variable bill price_jump_pct persists in billView via prev_paid_amount_minor & reverts cleanly on Undo
  const varBill = await saveBill(db, settings, {
    name: "Electricity",
    amount_kind: "variable",
    next_due_date: "2026-12-15",
    account: bank.id,
  });
  await payBill(db, settings, varBill.id, { amount: 1000, occurred_on: "2026-12-10" });
  const varPay2 = await payBill(db, settings, varBill.id, { amount: 1500, occurred_on: "2026-12-12" });
  assert.equal(varPay2.price_jump_pct, 50);
  assert.equal(varPay2.bill.price_jump_pct, 50);
  assert.ok(varPay2.transaction_id);
  await deleteTransaction(db, varPay2.transaction_id);
  const billsAfterUndo = await listBills(db, settings);
  const revertedVar = billsAfterUndo.find((b) => b.id === varBill.id);
  assert.equal(revertedVar?.last_paid_amount_minor, 100_000);
  assert.equal(revertedVar?.expected_amount_minor, 100_000);

  // 4. completePlannedExpense & settleIou op_id replays succeed even after full settlement + >50% partial!
  const pe = await savePlannedExpense(db, settings, { title: "Tyres", amount: 4000, target_month: "2026-12" });
  const peFull1 = await completePlannedExpense(db, settings, pe.planned.id, {
    amount: 4000,
    account: bank.id,
    op_id: "op-pe-r2",
  });
  const peFull2 = await completePlannedExpense(db, settings, pe.planned.id, {
    amount: 4000,
    account: bank.id,
    op_id: "op-pe-r2",
  });
  assert.equal(peFull2.transaction_id, peFull1.transaction_id);
  await assert.rejects(() => cancelPlannedExpense(db, pe.planned.id), /already paid/);

  const iou = await recordIou(db, settings, {
    person: "Sami",
    direction: "owed_to_me",
    amount: 1000,
    is_preexisting: true,
  });
  const sPart1 = await settleIou(db, settings, iou.iou.id, { amount: 600, account: bank.id, op_id: "op-iou-60" });
  const sPart2 = await settleIou(db, settings, iou.iou.id, { amount: 600, account: bank.id, op_id: "op-iou-60" });
  assert.equal(sPart2.transaction_id, sPart1.transaction_id);
  assert.equal(sPart2.iou.remaining_minor, 40_000);
  const sFull1 = await settleIou(db, settings, "Sami", { amount: 400, account: bank.id, op_id: "op-iou-40" });
  const sFull2 = await settleIou(db, settings, "Sami", { amount: 400, account: bank.id, op_id: "op-iou-40" });
  assert.equal(sFull2.transaction_id, sFull1.transaction_id);
  assert.equal(sFull2.iou.status, "settled");

  // 5. contributeToSavingsGoal blocks credit_card -> savings and empty/ambiguous goalRef
  const goalA = await saveSavingsGoal(db, settings, {
    name: "Save House",
    target: 100_000,
    linked_account_id: dps1.id,
  });
  await saveSavingsGoal(db, settings, { name: "Save Car", target: 50_000, linked_account_id: dps2.id });
  await assert.rejects(
    () => contributeToSavingsGoal(db, settings, "", { amount: 100, kind: "earmark", account: bank.id }),
    /Specify a savings goal/,
  );
  await assert.rejects(
    () => contributeToSavingsGoal(db, settings, "Save", { amount: 100, kind: "earmark", account: bank.id }),
    /Multiple savings goals/,
  );
  await assert.rejects(
    () =>
      contributeToSavingsGoal(db, settings, goalA.id, {
        amount: 5000,
        kind: "transfer",
        from_account: card.id,
        to_account: dps1.id,
      }),
    /must come from a liquid account/,
  );

  // 6. Transfer withdrawal from linked savings account updates goal saved_minor, and switching destination syncs goal_id
  const dep = await logTransaction(db, settings, {
    kind: "transfer",
    amount: 5000,
    account: bank.id,
    to_account: dps1.id,
    occurred_on: "2026-12-10",
  });
  let goals = await listSavingsGoals(db, settings);
  assert.equal(goals.find((g) => g.id === goalA.id)?.saved_minor, 500_000);
  // Edit destination from dps1 -> dps2 moves contribution from Save House -> Save Car!
  await editTransaction(db, settings, dep.transaction.id, { to_account: dps2.id });
  goals = await listSavingsGoals(db, settings);
  assert.equal(goals.find((g) => g.id === goalA.id)?.saved_minor, 0);
  assert.equal(goals.find((g) => g.name === "Save Car")?.saved_minor, 500_000);
  // Withdraw 2000 from dps2 -> bank lowers Save Car to 3000
  await logTransaction(db, settings, {
    kind: "transfer",
    amount: 2000,
    account: dps2.id,
    to_account: bank.id,
    occurred_on: "2026-12-11",
  });
  goals = await listSavingsGoals(db, settings);
  assert.equal(goals.find((g) => g.name === "Save Car")?.saved_minor, 300_000);

  // 7. Weekly bills expand across the whole month in getMoneySummary, and DPS bills are not double-counted in forecast
  await saveBill(db, settings, {
    name: "Weekly Gym",
    amount: 1000,
    cycle: "weekly",
    next_due_date: "2026-12-03",
    due_day: 3,
  });
  await saveBill(db, settings, {
    name: "Monthly DPS",
    amount: 10_000,
    cycle: "monthly",
    next_due_date: "2026-12-15",
    due_day: 15,
    account: bank.id,
    pay_to_account_id: dps1.id,
  });
  const decSummary = await getMoneySummary(db, settings, { month: "2026-12" });
  // Weekly Gym on Dec 3, 10, 17, 24, 31 = 5 * 1000 = 5,000 BDT (500,000 minor)
  assert.equal(decSummary.guardrails.unpaid_bills_this_month_minor, 500_000);
  const fc = await getCashflowForecast(db, settings, 2);
  assert.ok(!fc[0]?.bill_items.some((b) => b.name === "Monthly DPS"));

  // 8. Cross-category refunds keep drivers[].share_pct <= 100% & budget thresholds use exact integer math (79.5% < 80%)
  await setBudget(db, settings, { category: "Groceries", limit: 10_000 });
  await logTransaction(db, settings, {
    kind: "expense",
    amount: 7950,
    account: bank.id,
    category: "Groceries",
    merchant: "Shwapno",
    occurred_on: "2026-12-10",
  });
  await logTransaction(db, settings, {
    kind: "refund",
    amount: 7000,
    account: bank.id,
    category: "Shopping",
    merchant: "Daraz",
    occurred_on: "2026-12-10",
  });
  const pulse795 = await buildPostLogPulse(db, settings, "Groceries");
  assert.equal(pulse795.budget_alert, undefined); // 79.5% must NOT fire 80% alert early!
  const sRefund = await getMoneySummary(db, settings, { month: "2026-12" });
  const grocDriver = sRefund.guardrails.drivers.find((d) => d.category === "Groceries");
  // Positive categories: Groceries 7950 + Tyres 4000 + Electricity 1000 = 12950 -> 61% (never >100% from cross-cat refund!)
  assert.equal(grocDriver?.share_pct, 61);

  // 9. /spend does not false-positive "car" -> "Credit Card" and matches multi-word "city bank"
  const spendCar = await handleQuickSpendCommand(db, settings, "500 car");
  assert.ok(spendCar.html.includes("(Unassigned)"));
  const spendMulti = await handleQuickSpendCommand(db, settings, "450 lunch city bank");
  assert.ok(spendMulti.html.includes("(City Bank)"));
  assert.ok(spendMulti.html.includes("lunch"));

  // 10. Double deleteTransaction returns 404 via atomic guard, and batch assignTransactionAccounts works cleanly
  const u1 = await logTransaction(db, settings, {
    kind: "expense",
    amount: 100,
    merchant: "A",
    occurred_on: "2026-12-10",
  });
  const u2 = await logTransaction(db, settings, {
    kind: "expense",
    amount: 200,
    merchant: "B",
    occurred_on: "2026-12-10",
  });
  const batch = await assignTransactionAccounts(db, settings, [
    { id: u1.transaction.id, account: bank.id },
    { id: u2.transaction.id, account: bank.id },
  ]);
  assert.equal(batch.updated.length, 2);
  assert.equal(batch.errors.length, 0);
  await deleteTransaction(db, u1.transaction.id);
  await assert.rejects(() => deleteTransaction(db, u1.transaction.id), /not found|already deleted/i);
});

test("public logging policy exposes spending intent and participant shares only", () => {
  assert.deepEqual(
    [...PUBLIC_TRANSACTION_FIELDS].sort(),
    [
      "kind",
      "amount",
      "amount_minor",
      "account",
      "account_id",
      "to_account",
      "to_account_id",
      "fee",
      "fee_minor",
      "category",
      "merchant",
      "source",
      "note",
      "tags",
      "occurred_on",
      "budget_month",
      "split_with",
      "my_share",
      "my_share_minor",
      "op_id",
      "allow_duplicate",
    ].sort(),
  );
  assert.deepEqual([...PUBLIC_SPLIT_FIELDS].sort(), ["amount", "amount_minor", "person"]);
  const display = {
    kind: "expense",
    amount: 30,
    split_with: [{ person: "Friend", amount: 10, ui_hint: "participant" }],
    ui_hint: "draft",
  };
  assert.deepEqual(projectTransaction(display), {
    kind: "expense",
    amount: 30,
    split_with: [{ person: "Friend", amount: 10 }],
  });
});

test("signed-in Worker REST and MCP log/undo ordinary entries; MCP and Telegram post each ordinary batch item", async (t) => {
  const { db, sql, settings } = workspace();
  // Exercise the real HTTP routing, session/key lookup, CSRF and tools/call dispatch.
  // The two disjoint schemas share one local SQLite fixture; no outbound fetch is allowed.
  for (const m of migrations.control) for (const statement of m.statements) sql.exec(statement);
  t.mock.method(Db.prototype, "many", db.many);
  t.mock.method(Db.prototype, "tx", db.tx);
  t.mock.method(globalThis, "fetch", () => {
    throw Error("Unexpected outbound request");
  });
  const session = crypto.randomUUID();
  const key = `wbb_${crypto.randomUUID()}`;
  sql
    .prepare(
      "INSERT INTO users(id,email,name,db_name,db_url,created_at,bot_key_hash) VALUES('owner','owner@example.invalid','Fixture','local','https://workspace.invalid','now',?)",
    )
    .run(await sha256(key));
  sql
    .prepare("INSERT INTO sessions(hash,user_id,created_at,expires_at) VALUES(?,'owner','now','9999-01-01')")
    .run(await sha256(session));
  const env = { CONTROL_DB_URL: "https://control.invalid", TURSO_GROUP_TOKEN: "fixture" } as Env;
  async function api(method: string, path: string, data?: object) {
    const req = new Request(`https://app.invalid/api/money/${path}`, {
      method,
      headers: { Cookie: `wb_session=${session}`, "Content-Type": "application/json", "X-Requested-With": "briefing" },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    assert.ok(res.ok, await res.clone().text());
    return res.json();
  }
  async function rpc(name: string, args: object) {
    const req = new Request("https://app.invalid/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    assert.equal(res.status, 200);
    const { result } = await res.json();
    assert.equal(result.isError, false, JSON.stringify(result.content));
    return result.structuredContent;
  }
  const { account } = await api("POST", "accounts", { name: "Test wallet", type: "cash", opening_balance: 500 });
  const expense = { kind: "expense", account: account.name, amount: 25, merchant: "Lunch" };
  const rest = await api("POST", "transactions", expense);
  assert.equal(rest.transaction.account_id, account.id);
  assert.deepEqual((await api("DELETE", `transactions/${rest.transaction.id}`)).reversed, []);
  const logged = await rpc("log_transaction", { ...expense, merchant: "Snack" });
  assert.equal(logged.transaction.account_id, account.id);
  assert.deepEqual((await rpc("delete_transaction", { id: logged.transaction.id, confirm: true })).reversed, []);
  const entries = [
    { ...expense, merchant: "Grocery" },
    { ...expense, merchant: "Bus" },
  ];
  const batch = await rpc("log_transaction", { items: entries });
  assert.deepEqual(
    batch.results.map((r: { transaction: { merchant: string } }) => r.transaction.merchant),
    ["Grocery", "Bus"],
  );
  const parsed = await executeMoneyIntent(db, settings, { action: "money_log", items: entries }, false);
  assert.match(parsed.html, /Logged 2 items/);
  const single = await executeMoneyIntent(db, settings, { action: "money_log", ...expense }, false);
  const undo = single.buttons?.[0]?.[0]?.callback_data;
  assert.ok(undo);
  assert.match((await handleMoneyCallback(db, settings, undo)) ?? "", /Undid TX-/);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_transactions WHERE deleted_at IS NULL").get()?.n, 4);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_domain_receipts").get()?.n, 0);
});

test("dedicated parent and compound bill/savings operations certify only their completed effects", async () => {
  const { db, sql, settings } = workspace();
  const bank = await saveAccount(db, settings, { name: "Current", type: "bank", opening_balance: 1000 });
  const savings = await saveAccount(db, settings, { name: "Reserve", type: "savings" });
  const goal = await saveSavingsGoal(db, settings, { name: "Rainy day", target: 900, linked_account: savings.id });
  const bill = await saveBill(db, settings, {
    name: "Regular savings",
    amount: 75,
    account: bank.id,
    pay_to_account_id: savings.id,
    due_day: 12,
    next_due_date: "2026-12-12",
  });
  const { transaction_id: pay } = await payBill(db, settings, bill.id);
  assert.ok(pay);
  const proofs = (id: string) =>
    sql
      .prepare("SELECT operation, target_id, detail_id FROM money_domain_receipts WHERE tx_id = ? ORDER BY operation")
      .all(id)
      .map((r) => ({ ...r }));
  const sc = sql.prepare("SELECT id FROM money_savings_contributions WHERE tx_id = ?").get(pay);
  assert.ok(sc);
  assert.deepEqual(proofs(pay), [
    { operation: "bill_payment", target_id: bill.id, detail_id: null },
    { operation: "savings_transfer", target_id: goal.id, detail_id: sc.id },
  ]);
  await deleteTransaction(db, pay);
  assert.equal((await listSavingsGoals(db, settings))[0]?.saved_minor, 0);
  assert.equal((await listBills(db, settings))[0]?.next_due_date, "2026-12-12");
  const { planned } = await savePlannedExpense(db, settings, { title: "Service", amount: 100 });
  const partial = await completePlannedExpense(db, settings, planned.id, { amount: 25, partial: true });
  assert.deepEqual(proofs(partial.transaction_id), [
    { operation: "plan_payment", target_id: planned.id, detail_id: null },
  ]);
  await deleteTransaction(db, partial.transaction_id);
  assert.equal(
    sql.prepare("SELECT paid_minor FROM money_planned_expenses WHERE id = ?").get(planned.id)?.paid_minor,
    0,
  );
  const loan = await recordIou(db, settings, {
    direction: "owed_to_me",
    person: "Friend",
    amount: 20,
    account: bank.id,
  });
  assert.ok(loan.transaction_id);
  const settled = await settleIou(db, settings, loan.iou.id, { amount: 5, account: bank.id });
  assert.ok(settled.transaction_id);
  assert.deepEqual(proofs(loan.transaction_id), [{ operation: "iou_origin", target_id: loan.iou.id, detail_id: null }]);
  assert.deepEqual(proofs(settled.transaction_id), [
    { operation: "iou_repayment", target_id: loan.iou.id, detail_id: null },
  ]);
  await deleteTransaction(db, settled.transaction_id);
  assert.equal((await listIous(db)).ious[0]?.remaining_minor, 2000);
  await deleteTransaction(db, loan.transaction_id);
  assert.equal((await listIous(db, { includeSettled: true })).ious[0]?.status, "forgiven");
});

test("split participants and account reassignment use the generated group and IOU receipts", async () => {
  const { db, sql, settings } = workspace();
  const a = await saveAccount(db, settings, { name: "First wallet", type: "cash" });
  const b = await saveAccount(db, settings, { name: "Second wallet", type: "cash" });
  const lunch = {
    kind: "expense",
    amount: 60,
    my_share: 35,
    split_with: [{ person: "Guest", amount: 25 }],
    op_id: "lunch-split",
  };
  const split = await logTransaction(db, settings, lunch);
  assert.equal((await logTransaction(db, settings, lunch)).transaction.id, split.transaction.id);
  const root = split.transaction;
  assert.ok(root.split_group_id);
  const rows = sql
    .prepare("SELECT * FROM money_domain_receipts WHERE target_id = ? ORDER BY operation")
    .all(root.split_group_id);
  assert.deepEqual(
    rows.map((r) => [r.operation, r.detail_id]),
    [
      ["split_root", null],
      ["split_share", split.created_ious?.[0]],
    ],
  );
  const member = String(rows[1]?.tx_id);
  const account = () => sql.prepare("SELECT account_id FROM money_transactions WHERE id = ?").get(member)?.account_id;
  assert.deepEqual((await assignTransactionAccounts(db, settings, [{ id: root.id, account: a.id }])).errors, []);
  assert.equal(account(), a.id);
  await editTransaction(db, settings, root.id, { account: b.id });
  assert.equal(account(), b.id);
  await deleteTransaction(db, root.id);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM money_transactions WHERE deleted_at IS NULL").get()?.n, 0);
  assert.equal((await listIous(db, { includeSettled: true })).ious[0]?.status, "forgiven");
});

test("forward migration does not certify historical bill payments, even when the ledger and parent agree", async () => {
  const id = "TX-0001";
  const bill = "BL-001";
  // Ordinary paid monthly bill in a v12 workspace, before typed receipts existed.
  const { db, sql, settings } = workspace((old) => {
    old
      .prepare(
        "INSERT INTO money_bills (id,name,expected_amount_minor,last_paid_amount_minor,due_day,next_due_date,created_at,updated_at) VALUES (?,'Historical membership',5000,5000,12,'2026-12-12','2026-10-12','2026-11-12')",
      )
      .run(bill);
    old
      .prepare(
        "INSERT INTO money_transactions (id,kind,amount_minor,bill_id,occurred_on,budget_month,created_at,updated_at) VALUES (?,'expense',5000,?,'2026-11-12','2026-11','2026-11-12','2026-11-12')",
      )
      .run(id, bill);
  });
  const snapshot = () =>
    ["money_transactions", "money_bills", "money_domain_receipts", "money_audit_log"].map((t) =>
      sql.prepare(`SELECT * FROM ${t}`).all(),
    );
  const before = snapshot();
  assert.equal(before[2]?.length, 0);
  await assert.rejects(deleteTransaction(db, id), { status: 409, code: "unverified_money_effect" });
  assert.deepEqual(snapshot(), before);
  // An uncertified previous payment is not evidence for rewriting the parent's prior amounts.
  const paid = await payBill(db, settings, bill);
  assert.ok(paid.transaction_id);
  const crossover = snapshot();
  await assert.rejects(deleteTransaction(db, paid.transaction_id), { status: 409, code: "unverified_money_effect" });
  assert.deepEqual(snapshot(), crossover);
});

test("each posting interface can replay its own savings transfer; the ordinary ledger eligibility is explicit", async () => {
  const { db, sql, settings } = workspace();
  const bank = await saveAccount(db, settings, { name: "Checking", type: "bank" });
  const savings = await saveAccount(db, settings, { name: "Savings", type: "savings" });
  const goal = await saveSavingsGoal(db, settings, { name: "Fund", target: 300, linked_account: savings.id });
  const transfer = { kind: "transfer", amount: 25, account: bank.id, to_account: savings.id, op_id: "deposit-1" };
  const deposit = await logTransaction(db, settings, transfer);
  assert.equal((await logTransaction(db, settings, transfer)).transaction.id, deposit.transaction.id);
  const contribution = {
    kind: "transfer",
    amount: 10,
    from_account: bank.id,
    to_account: savings.id,
    op_id: "contribution-1",
  };
  const explicit = await contributeToSavingsGoal(db, settings, goal.id, contribution);
  const again = await contributeToSavingsGoal(db, settings, goal.id, contribution);
  assert.equal(again.contribution_id, explicit.contribution_id);
  assert.equal(again.transaction_id, explicit.transaction_id);
  assert.ok(explicit.transaction_id);
  const stored = (id: string) => sql.prepare("SELECT * FROM money_transactions WHERE id = ?").get(id) as Row;
  assert.ok(isLedgerReplay(stored(deposit.transaction.id)));
  assert.equal(isLedgerReplay(stored(explicit.transaction_id)), false);
  await deleteTransaction(db, explicit.transaction_id);
  await deleteTransaction(db, deposit.transaction.id);
  assert.equal((await listSavingsGoals(db, settings))[0]?.saved_minor, 0);
});
