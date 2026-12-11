// MCP tool schemas and dispatchers for Personal Money Management (called from worker/src/mcp.ts).

import type { Db } from "./db.ts";
import { HttpError } from "./http.ts";
import {
  assignTransactionAccounts,
  deleteTransaction,
  editTransaction,
  listAccounts,
  logTransaction,
  reconcileAccount,
  saveAccount,
  searchTransactions,
} from "./money.ts";
import { moneyDb, validMoneySettings } from "./money_currency.ts";
import { buildPostLogPulse, checkAffordability, getCashflowForecast, getMoneySummary } from "./money_guard.ts";
import {
  cancelPlannedExpense,
  completePlannedExpense,
  contributeToSavingsGoal,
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
} from "./money_plan.ts";
import { loadSettings } from "./tasks.ts";

export const MONEY_MCP_INSTRUCTIONS = [
  "7. Money Management: Use the money_* / ledger tools for all personal finances (accounts/locations, expenses, income sources, ATM withdrawals & transfers with fees, split bills, planned TBD-date expenses, bills with soft/hard deadlines, IOUs, budgets, and savings goals).",
  "Never compute balances, Safe-to-Spend, or affordability in your head — always call get_money_summary, get_cashflow_forecast, or check_affordability.",
  "If the user logs an expense or income WITHOUT saying which account (Bank, bKash/Nagad, Cash) they used, OMIT account so it is saved as Unassigned (never guess!). Later use search_transactions(unassigned_only=true) and assign_transaction_accounts to label them.",
  "For ATM withdrawals ('withdrew 10k from bank') or bKash cash-outs, log kind='transfer' from the bank/MFS to Cash (including any fee). For salary arriving in the last ~10 days of the month, budget_month automatically assigns to next month.",
].join(" ");

export const MONEY_TOOLS = [
  {
    name: "get_money_summary",
    description:
      "Full financial snapshot: money locations (Bank, Mobile Banking, Cash, Savings, Credit Card), strict Safe-to-Spend, daily allowance, burn-rate & savings breach forecast, top spend drivers, 100k savings goals & ETAs, category budgets, upcoming bills (soft & hard deadlines), planned spends, IOUs, income by source, and unassigned count.",
    inputSchema: {
      type: "object",
      properties: {
        month: { type: "string", description: "Optional YYYY-MM (defaults to current month)." },
      },
    },
  },
  {
    name: "get_cashflow_forecast",
    description:
      "Multi-month cashflow projection including expected income, early ring-fenced salary, recurring bills, flexible TBD-date planned expenses, EMIs, and monthly savings targets.",
    inputSchema: {
      type: "object",
      properties: {
        months: { type: "integer", minimum: 1, maximum: 12, description: "Number of months to project (default 3)." },
      },
    },
  },
  {
    name: "check_affordability",
    description:
      "Deterministic 'Can I afford this?' simulator. Shows exact impact on Safe-to-Spend, daily allowance, and this month's savings target with clear trade-offs.",
    inputSchema: {
      type: "object",
      properties: {
        amount: { type: "number", description: "Amount in major units (e.g. 6500 for 6,500 BDT)." },
        title: { type: "string", description: "Optional item name (e.g. 'Headphones')." },
        month: { type: "string", description: "Optional target YYYY-MM." },
      },
      required: ["amount"],
    },
  },
  {
    name: "list_accounts",
    description:
      "List all money accounts (Bank, Mobile Banking/MFS, Cash, Savings/DPS, Credit Card) with live balances and earmarked amounts.",
    inputSchema: {
      type: "object",
      properties: { include_archived: { type: "boolean" } },
    },
  },
  {
    name: "save_account",
    description:
      "Create or update a money location account (bank, mfs, cash, savings, dps_fdr, credit_card). Use opening_balance for Day-1 starting cash (not counted as income).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Existing ACC-xxx ID to update; omit to create." },
        name: { type: "string", description: "e.g. 'City Bank', 'bKash', 'Cash'." },
        type: { type: "string", enum: ["bank", "mfs", "cash", "savings", "dps_fdr", "credit_card"] },
        aliases: { type: "array", items: { type: "string" }, description: "Short aliases e.g. ['City', 'main bank']." },
        opening_balance: { type: "number", description: "Starting balance in major units (Day-1 safe, not income)." },
        credit_limit: { type: "number" },
        statement_day: { type: "integer", minimum: 1, maximum: 31 },
        due_day: { type: "integer", minimum: 1, maximum: 31 },
      },
      required: ["name", "type"],
    },
  },
  {
    name: "reconcile_account",
    description:
      "Snap an account's balance to its actual real-world amount (e.g. 'my cash wallet is around 2,000') by logging a clean Reconciliation adjustment.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "Account ID, name, alias, or type (e.g. 'Cash', 'bKash', 'ACC-001')." },
        actual_balance: { type: "number", description: "Current actual balance in major units." },
        op_id: { type: "string", description: "Reuse this key to retry the same account and actual balance." },
        note: { type: "string" },
      },
      required: ["account", "actual_balance"],
    },
  },
  {
    name: "log_transaction",
    description:
      "Log one or multiple transactions (expense, income with source, transfer/ATM withdrawal/bKash cash-out with optional fee, refund, or split bill). Omit account if user didn't specify Bank/MFS/Cash so it stays Unassigned for later labeling. Salary on/after early_salary_day auto-assigns to next budget_month.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "Optional batch of transactions to log in one call.",
          items: { type: "object" },
        },
        kind: { type: "string", enum: ["expense", "income", "transfer", "refund", "adjustment"] },
        amount: { type: "number", description: "Amount in major units (e.g. 450 or 92.5)." },
        fee: {
          type: "number",
          description: "Optional transfer/cash-out fee in major units (booked to Fees & Charges).",
        },
        account: {
          type: "string",
          description: "Account ID/name/alias. OMIT if user didn't mention where money came from/went.",
        },
        to_account: {
          type: "string",
          description: "Destination account for transfers/withdrawals (defaults to Cash if omitted on withdrawal).",
        },
        category: {
          type: "string",
          description: "Expense category (e.g. 'Food & Dining') or Income source type ('Salary', 'Freelance', etc.).",
        },
        merchant: {
          type: "string",
          description: "Merchant name or income payer/source (e.g. 'Uber', 'Unimart', 'Sazim').",
        },
        note: { type: "string" },
        tags: { type: "array", items: { type: "string" }, description: "Optional event tags e.g. ['#eid', '#trip']." },
        occurred_on: { type: "string", description: "YYYY-MM-DD (defaults to today)." },
        budget_month: {
          type: "string",
          description: "Optional YYYY-MM override (auto next month for late-month salary).",
        },
        split_with: {
          type: "array",
          description:
            "For split expenses: list of { person, amount? }. Deducts total from account, logs only your share as expense, and creates owed_to_me IOUs.",
          items: {
            type: "object",
            properties: { person: { type: "string" }, amount: { type: "number" } },
            required: ["person"],
          },
        },
        my_share: { type: "number", description: "Your share on a split expense (optional; computed automatically)." },
        op_id: { type: "string", description: "Idempotency key for safe retries." },
      },
    },
  },
  {
    name: "search_transactions",
    description:
      "Search transactions by text, merchant, category, tag, account, kind, date range, budget_month, or unassigned_only=true (shows all spends/income missing a Bank/MFS/Cash label).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        kind: { type: "string", enum: ["expense", "income", "transfer", "refund", "adjustment"] },
        account: { type: "string" },
        category: { type: "string" },
        tag: { type: "string" },
        month: { type: "string", description: "Filter by budget_month (YYYY-MM)." },
        since: { type: "string", description: "YYYY-MM-DD" },
        until: { type: "string", description: "YYYY-MM-DD" },
        unassigned_only: { type: "boolean", description: "True to list only transactions with no account assigned." },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      },
    },
  },
  {
    name: "edit_transaction",
    description: "Edit a transaction's amount, account, category, merchant, note, tags, date, or budget_month.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "TX-xxxx" },
        amount: { type: "number" },
        fee: { type: "number" },
        account: { type: ["string", "null"] },
        to_account: { type: ["string", "null"] },
        category: { type: "string" },
        merchant: { type: "string" },
        note: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        occurred_on: { type: "string" },
        budget_month: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "assign_transaction_accounts",
    description: "Batch-assign accounts (Bank, bKash, Cash, etc.) to previously unassigned transactions in one call.",
    inputSchema: {
      type: "object",
      properties: {
        assignments: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "TX-xxxx" },
              account: { type: "string", description: "Account ID, name, alias, or type." },
            },
            required: ["id", "account"],
          },
        },
      },
      required: ["assignments"],
    },
  },
  {
    name: "delete_transaction",
    description:
      "Soft-delete (Undo) a transaction and cleanly reverse any linked IOU repayment, planned-expense payment, split receivables, or savings contribution.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "TX-xxxx" } },
      required: ["id"],
    },
  },
  {
    name: "plan_expense",
    description:
      "Schedule a flexible planned future expense (exact date OR target_month with date TBD OR undated). Supports multi-month EMI splits and optional linked Personal task or Telegram reminder.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Existing PE-xxx to edit; omit to create." },
        title: { type: "string" },
        amount: { type: "number", description: "Estimated amount in major units." },
        category: { type: "string" },
        target_month: { type: "string", description: "YYYY-MM when date is TBD (e.g. next month)." },
        due_date: { type: "string", description: "Optional exact YYYY-MM-DD." },
        account: { type: "string" },
        emi_months: { type: "integer", minimum: 1, maximum: 60, description: "Split across N monthly installments." },
        create_task: { type: "boolean", description: "Also create a linked Personal task (T-xxx)." },
        create_reminder_at: { type: "string", description: "Optional local reminder datetime (YYYY-MM-DD HH:MM)." },
        notes: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["title", "amount"],
    },
  },
  {
    name: "list_planned_expenses",
    description: "List upcoming/open planned expenses (optionally filtered by YYYY-MM).",
    inputSchema: {
      type: "object",
      properties: { month: { type: "string" }, include_closed: { type: "boolean" } },
    },
  },
  {
    name: "complete_planned_expense",
    description:
      "Record a payment and update its plan. A partial below the estimate leaves linked items alone. A final payment handles linked tasks/reminders even if the actual amount is lower. To finalize an already-covered partial without posting money, omit amount and partial; transaction_id is null.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "PE-xxx" },
        amount: { type: "number", description: "Actual amount paid (defaults to remaining estimate)." },
        account: { type: "string" },
        occurred_on: { type: "string" },
        merchant: { type: "string" },
        note: { type: "string" },
        partial: {
          type: "boolean",
          description: "Keep a balance below the estimate open; otherwise finalize at the actual paid amount.",
        },
        op_id: { type: "string", description: "Reuse this key to retry one payment on this plan." },
        cancel: { type: "boolean", description: "True to cancel instead of paying." },
      },
      required: ["id"],
    },
  },
  {
    name: "rollover_planned_expenses",
    description: "Move unfinished planned expenses from past months into the current (or target) month.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" } },
        to_month: { type: "string", description: "Target YYYY-MM (defaults to current month)." },
      },
    },
  },
  {
    name: "list_bills",
    description:
      "List recurring bills and subscriptions with soft & hard deadlines, urgency status, and price-jump indicators.",
    inputSchema: {
      type: "object",
      properties: { include_inactive: { type: "boolean" } },
    },
  },
  {
    name: "save_bill",
    description:
      "Create or update a recurring bill/subscription/family commitment. Supports fixed/variable amount, hard deadline (due_day/next_due_date), optional soft deadline (soft_due_day or soft_days_before), credit-card transfer payments (pay_to_account), and active/paused/trial/cancelled status.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Existing BL-xxx to edit; omit to create." },
        name: { type: "string" },
        amount: { type: "number", description: "Expected amount in major units (0 allowed for variable)." },
        amount_kind: { type: "string", enum: ["fixed", "variable"] },
        category: { type: "string" },
        account: { type: "string", description: "Default pay-from account." },
        pay_to_account: { type: "string", description: "Set to Credit Card account so paying books as a Transfer." },
        cycle: { type: "string", enum: ["weekly", "monthly", "quarterly", "yearly"] },
        due_day: {
          type: "integer",
          minimum: 1,
          maximum: 31,
          description: "Hard deadline day of month (31 = last day).",
        },
        soft_due_day: {
          type: "integer",
          minimum: 1,
          maximum: 31,
          description: "Optional soft deadline day of month (warning).",
        },
        soft_days_before: {
          type: "integer",
          minimum: 1,
          maximum: 30,
          description: "Alternative: soft deadline N days before hard deadline.",
        },
        next_due_date: { type: "string", description: "Optional explicit YYYY-MM-DD hard deadline." },
        auto_pay: { type: "boolean" },
        status: { type: "string", enum: ["active", "paused", "trial", "cancelled"] },
        remind_days_before: { type: "integer", minimum: 0, maximum: 30 },
        notes: { type: "string" },
      },
      required: ["name"],
    },
  },
  {
    name: "pay_bill",
    description:
      "Mark a bill paid (logs expense or credit-card transfer and advances next due + soft dates) or skip one cycle.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "BL-xxx" },
        amount: { type: "number", description: "Actual amount paid (required for variable bills)." },
        account: { type: "string" },
        occurred_on: { type: "string" },
        note: { type: "string" },
        expected_due_date: {
          type: "string",
          description: "The displayed due date (YYYY-MM-DD). Pay or skip only that occurrence.",
        },
        op_id: {
          type: "string",
          description: "Use the same key to retry one payment. For a skip, supply expected_due_date instead.",
        },
        skip: { type: "boolean" },
      },
      required: ["id"],
    },
  },
  {
    name: "list_ious",
    description: "List lending/borrowing IOUs grouped by person with running net balances.",
    inputSchema: {
      type: "object",
      properties: { person: { type: "string" }, include_settled: { type: "boolean" } },
    },
  },
  {
    name: "record_iou",
    description:
      "Record lending money to someone ('owed_to_me') or borrowing ('i_owe'). Set is_preexisting=true for Day-1 debts that shouldn't change current cash.",
    inputSchema: {
      type: "object",
      properties: {
        person: { type: "string" },
        direction: { type: "string", enum: ["owed_to_me", "i_owe"] },
        amount: { type: "number" },
        account: { type: "string" },
        is_preexisting: { type: "boolean" },
        op_id: { type: "string", description: "Reuse this key to retry recording the same new or pre-existing IOU." },
        due_date: { type: "string" },
        note: { type: "string" },
      },
      required: ["person", "direction", "amount"],
    },
  },
  {
    name: "settle_iou",
    description:
      "Record a full or partial repayment on an IOU (by IOU-xxx ID or person name), or forgive/write off the remaining balance.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "IOU-xxx ID or person name." },
        amount: { type: "number", description: "Repayment amount (defaults to full remaining)." },
        account: { type: "string" },
        forgive: { type: "boolean" },
        op_id: { type: "string", description: "Reuse this key to retry one cash repayment. Not used for forgiveness." },
        note: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "get_savings_goals",
    description: "List cumulative savings goals (e.g. 100k target) with progress %, planned ETA, and actual-pace ETA.",
    inputSchema: { type: "object", properties: { month: { type: "string" } } },
  },
  {
    name: "save_savings_goal",
    description:
      "Create or update a cumulative savings goal (e.g. 'Save 100k') with optional opening_saved and linked savings/DPS account.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        target: { type: "number" },
        opening_saved: { type: "number" },
        linked_account: { type: "string" },
        status: { type: "string", enum: ["active", "completed", "archived"] },
        notes: { type: "string" },
      },
      required: ["name", "target"],
    },
  },
  {
    name: "contribute_savings",
    description:
      "Add money to a savings goal either via transfer (from liquid account -> savings account) OR virtual earmark inside a liquid account (protects it from Safe-to-Spend).",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "Goal ID (SG-xxx) or goal name." },
        amount: { type: "number", description: "Major units. A negative earmark withdraws from the selected bucket." },
        op_id: { type: "string", description: "Reuse this key to retry one contribution to this goal." },
        kind: { type: "string", enum: ["earmark", "transfer"], description: "Default 'earmark'." },
        account: {
          type: "string",
          description: "Liquid account holding the earmarked money, or source account for transfer.",
        },
        to_account: { type: "string", description: "Destination savings account for kind='transfer'." },
        month: { type: "string" },
        note: { type: "string" },
      },
      required: ["goal", "amount"],
    },
  },
  {
    name: "set_monthly_savings_target",
    description:
      "Set or override a specific month's savings target (e.g. 5,000 for this month instead of the 10,000 default).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "number", description: "Monthly savings target in major units." },
        month: { type: "string", description: "YYYY-MM (defaults to current month)." },
        notes: { type: "string" },
      },
      required: ["target"],
    },
  },
  {
    name: "set_budget",
    description: "Set a monthly budget limit for an expense category (pass limit=0 to remove).",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string" },
        limit: { type: "number", description: "Monthly limit in major units (0 to delete)." },
        month: { type: "string", description: "'*' for default every month, or specific YYYY-MM." },
      },
      required: ["category", "limit"],
    },
  },
] as const;

export const MONEY_TOOL_NAMES = new Set<string>(MONEY_TOOLS.map((t) => t.name));

export async function callMoneyTool(ws: Db, name: string, args: Record<string, unknown>): Promise<unknown> {
  const loaded = await loadSettings(ws);
  validMoneySettings(loaded);
  const settings = loaded.settings;
  const readOnly = /^(get_|list_|search_)/.test(name) || name === "check_affordability";
  ws = moneyDb(ws, settings, !readOnly);
  switch (name) {
    case "get_money_summary":
      return getMoneySummary(ws, settings, { month: typeof args.month === "string" ? args.month : undefined });
    case "get_cashflow_forecast":
      return { forecast: await getCashflowForecast(ws, settings, Math.trunc(Number(args.months)) || 3) };
    case "check_affordability":
      return checkAffordability(ws, settings, {
        amount: args.amount,
        amount_minor: args.amount_minor,
        month: typeof args.month === "string" ? args.month : undefined,
        title: typeof args.title === "string" ? args.title : undefined,
      });
    case "list_accounts":
      return { accounts: await listAccounts(ws, { includeArchived: args.include_archived === true }) };
    case "save_account":
      return { account: await saveAccount(ws, settings, args as Parameters<typeof saveAccount>[2], "mcp") };
    case "reconcile_account":
      return reconcileAccount(ws, settings, String(args.account ?? ""), args, "mcp");
    case "log_transaction": {
      if (args.items !== undefined) {
        if (!Array.isArray(args.items) || args.items.length === 0) {
          throw new HttpError(422, "invalid", "items must be a non-empty array of transaction objects.");
        }
        if (args.items.length > 15) {
          throw new HttpError(422, "invalid", "At most 15 transactions per batch call.");
        }
        const preloadedAccounts = await listAccounts(ws, { includeArchived: true });
        const results = [];
        const expenseCats: string[] = [];
        for (const item of args.items) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            throw new HttpError(422, "invalid", "Each entry in items must be a transaction object.");
          }
          const r = await logTransaction(ws, settings, item, "mcp", preloadedAccounts);
          if (r.transaction.kind === "expense") expenseCats.push(r.transaction.category);
          results.push(r);
        }
        const pulse = expenseCats.length > 0 ? await buildPostLogPulse(ws, settings, expenseCats) : undefined;
        return {
          results,
          ...(pulse
            ? { pulse: pulse.pulse, budget_alert: pulse.budget_alert, budget_alerts: pulse.budget_alerts }
            : {}),
        };
      }
      const res = await logTransaction(ws, settings, args, "mcp");
      const pulse =
        res.transaction.kind === "expense"
          ? await buildPostLogPulse(ws, settings, res.transaction.category)
          : undefined;
      return { ...res, ...(pulse ? { pulse: pulse.pulse, budget_alert: pulse.budget_alert } : {}) };
    }
    case "search_transactions":
      return searchTransactions(ws, {
        q: typeof args.query === "string" ? args.query : undefined,
        kind: typeof args.kind === "string" ? args.kind : undefined,
        account: typeof args.account === "string" ? args.account : undefined,
        category: typeof args.category === "string" ? args.category : undefined,
        tag: typeof args.tag === "string" ? args.tag : undefined,
        month: typeof args.month === "string" ? args.month : undefined,
        since: typeof args.since === "string" ? args.since : undefined,
        until: typeof args.until === "string" ? args.until : undefined,
        unassigned_only: args.unassigned_only === true,
        limit: Math.trunc(Number(args.limit)) || 100,
      });
    case "edit_transaction":
      return { transaction: await editTransaction(ws, settings, String(args.id ?? ""), args, "mcp") };
    case "assign_transaction_accounts":
      return assignTransactionAccounts(ws, settings, args.assignments, "mcp");
    case "delete_transaction":
      return deleteTransaction(ws, String(args.id ?? ""), "mcp");
    case "plan_expense":
      return savePlannedExpense(ws, settings, args as Parameters<typeof savePlannedExpense>[2], "mcp");
    case "list_planned_expenses":
      return {
        planned: await listPlannedExpenses(ws, {
          month: typeof args.month === "string" ? args.month : undefined,
          includeClosed: args.include_closed === true,
        }),
      };
    case "complete_planned_expense":
      if (args.cancel === true) {
        return {
          planned: await cancelPlannedExpense(ws, String(args.id ?? ""), "mcp", settings.user.timezone || "UTC"),
        };
      }
      return completePlannedExpense(ws, settings, String(args.id ?? ""), args, "mcp");
    case "rollover_planned_expenses":
      return rolloverPlannedExpenses(ws, settings, { ids: args.ids, to_month: args.to_month }, "mcp");
    case "list_bills":
      return { bills: await listBills(ws, settings, { includeInactive: args.include_inactive === true }) };
    case "save_bill":
      return { bill: await saveBill(ws, settings, args as Parameters<typeof saveBill>[2], "mcp") };
    case "pay_bill":
      return payBill(ws, settings, String(args.id ?? ""), args, "mcp");
    case "list_ious":
      return listIous(ws, {
        person: typeof args.person === "string" ? args.person : undefined,
        includeSettled: args.include_settled === true,
      });
    case "record_iou":
      return recordIou(ws, settings, args as Parameters<typeof recordIou>[2], "mcp");
    case "settle_iou":
      return settleIou(ws, settings, String(args.id ?? ""), args, "mcp");
    case "get_savings_goals":
      return {
        goals: await listSavingsGoals(ws, settings, { month: typeof args.month === "string" ? args.month : undefined }),
      };
    case "save_savings_goal":
      return { goal: await saveSavingsGoal(ws, settings, args as Parameters<typeof saveSavingsGoal>[2], "mcp") };
    case "contribute_savings":
      return contributeToSavingsGoal(ws, settings, String(args.goal ?? ""), args, "mcp");
    case "set_monthly_savings_target":
      return setMonthlySavingsTarget(ws, settings, args, "mcp");
    case "set_budget":
      return setBudget(ws, settings, args as Parameters<typeof setBudget>[2], "mcp");
    default:
      throw new HttpError(404, "unknown_tool", `Unknown tool ${name}.`);
  }
}
