// Planning & commitments engine: Bills (soft & hard deadlines, credit-card transfer payments, price-jump checks),
// Flexible Planned Expenses (exact date, target_month TBD, EMIs, optional Personal task/reminder links, rollover),
// People IOU ledger (running balances, partial settlements, Day-1 pre-existing IOUs, forgive/write-off),
// Cumulative Savings Goals (100k progress, dedicated savings transfers + virtual earmarks, dual live ETAs),
// Monthly Savings Targets, and Category Budgets.

import {
  MONEY_BILL_CYCLES,
  MONEY_BILL_STATUSES,
  MONEY_IOU_DIRECTIONS,
  type MoneyAccountView,
  type MoneyBillCycle,
  type MoneyBillStatus,
  type MoneyBillUrgency,
  type MoneyBillView,
  type MoneyIouDirection,
  type MoneyIouStatus,
  type MoneyIouView,
  type MoneyPersonSummary,
  type MoneyPlannedExpenseView,
  type MoneyPlannedStatus,
  type MoneySavingsGoalView,
  type Settings,
} from "../../shared/types.ts";
import { type Db, DbError, num, type Row, type Stmt, str } from "./db.ts";
import { HttpError } from "./http.ts";
import {
  addMonths,
  advanceDateByCycle,
  allocMoneyIds,
  cashlessMoneyKey,
  checkText,
  clampDateForMonth,
  diffDays,
  formatMinor,
  isValidIsoDate,
  isValidYearMonth,
  LIQUID_ACCOUNT_TYPES,
  listAccounts,
  logDomainTransaction,
  logMoneyAudit,
  moneyAuditStatement,
  moneyOpId,
  monthOf,
  newGroupId,
  nextMoneyId,
  normalizeTags,
  parseJsonStrings,
  parseMinor,
  resolveAccountFromList,
  SAVINGS_ACCOUNT_TYPES,
  todayInTz,
  unusedMoneyOperation,
} from "./money.ts";
import { checkTargetUnits, linkedPlanUnit } from "./money_currency.ts";
import { requireCompletedLink, unverifiedEffect } from "./money_receipts.ts";
import {
  addCalendarDays,
  addReminder,
  localDateTimeToUtcIso,
  REMINDER_WITH_ANCHOR,
  reminderCompletionWrites,
} from "./reminders.ts";
import { ACTIVE, addTask, taskStatusWrites } from "./tasks.ts";
import { now } from "./users.ts";

// ---- Bills (Soft & Hard Deadlines) ----

export function computeSoftDueDate(
  nextDueDate: string,
  softDueDay: number | null,
  softDaysBefore: number | null,
): string | null {
  if (softDaysBefore !== null && softDaysBefore > 0) {
    return addCalendarDays(nextDueDate, -softDaysBefore);
  }
  if (softDueDay !== null && softDueDay >= 1 && softDueDay <= 31) {
    const candidate = clampDateForMonth(monthOf(nextDueDate), softDueDay);
    if (candidate <= nextDueDate) return candidate;
    return clampDateForMonth(addMonths(monthOf(nextDueDate), -1), softDueDay);
  }
  return null;
}

export function computeBillUrgency(
  today: string,
  nextDueDate: string,
  nextSoftDueDate: string | null,
  remindDaysBefore: number,
  status: MoneyBillStatus,
): MoneyBillUrgency {
  if (status !== "active" && status !== "trial") return "ok";
  if (today > nextDueDate) return "overdue";
  if (today === nextDueDate) return "hard_due";
  if (nextSoftDueDate) {
    return today >= nextSoftDueDate ? "soft_due" : "ok";
  }
  if (diffDays(today, nextDueDate) <= remindDaysBefore) return "soon";
  return "ok";
}

export function billView(r: Row, accountNames: Map<string, string>, today: string): MoneyBillView {
  const accountId = r.account_id ? str(r.account_id) : null;
  const payToId = r.pay_to_account_id ? str(r.pay_to_account_id) : null;
  const status = (str(r.status) || "active") as MoneyBillStatus;
  const nextDue = str(r.next_due_date);
  const nextSoft = r.next_soft_due_date ? str(r.next_soft_due_date) : null;
  const remindDays = num(r.remind_days_before);
  const amountKind: "fixed" | "variable" = str(r.amount_kind) === "variable" ? "variable" : "fixed";
  const expected = num(r.expected_amount_minor);
  const lastPaid =
    r.last_paid_amount_minor === null || r.last_paid_amount_minor === undefined ? null : num(r.last_paid_amount_minor);
  const prevPaid =
    r.prev_paid_amount_minor === null || r.prev_paid_amount_minor === undefined ? null : num(r.prev_paid_amount_minor);
  const baseline = amountKind === "variable" ? (prevPaid ?? 0) : expected;
  const priceJumpPct =
    lastPaid !== null && lastPaid > 0 && baseline > 0 && Math.abs(lastPaid - baseline) / baseline >= 0.15
      ? Math.round(((lastPaid - baseline) / baseline) * 100)
      : null;

  return {
    id: str(r.id),
    name: str(r.name),
    category: str(r.category) || "Utilities & Bills",
    amount_kind: amountKind,
    expected_amount_minor: expected,
    last_paid_amount_minor: lastPaid,
    currency: str(r.currency) || "BDT",
    account_id: accountId,
    account_name: accountId ? (accountNames.get(accountId) ?? accountId) : "",
    pay_to_account_id: payToId,
    pay_to_account_name: payToId ? (accountNames.get(payToId) ?? payToId) : "",
    cycle: (str(r.cycle) || "monthly") as MoneyBillCycle,
    due_day: num(r.due_day) || 1,
    soft_due_day: r.soft_due_day === null || r.soft_due_day === undefined ? null : num(r.soft_due_day),
    soft_days_before: r.soft_days_before === null || r.soft_days_before === undefined ? null : num(r.soft_days_before),
    next_due_date: nextDue,
    next_soft_due_date: nextSoft,
    auto_pay: num(r.auto_pay) === 1,
    status,
    remind_days_before: remindDays,
    notes: str(r.notes),
    urgency: computeBillUrgency(today, nextDue, nextSoft, remindDays, status),
    price_jump_pct: priceJumpPct,
    revision: num(r.revision) || 1,
    created_at: str(r.created_at),
    updated_at: str(r.updated_at),
  };
}

// Read the reminder alongside its bill, not via another digest subrequest.
const snoozeColumn = "(SELECT value FROM money_meta WHERE key = 'bill-snooze:' || money_bills.id) AS snooze";

function digestDeferred(row: Row, today: string): boolean {
  const marker = str(row.snooze);
  const until = marker.slice(0, 10);
  return (
    until > today &&
    isValidIsoDate(until) &&
    marker === `${until}:${row.revision}:${row.next_due_date}:${row.created_at}`
  );
}

export async function listBills(
  ws: Db,
  settings: Settings,
  opts?: { includeInactive?: boolean; digestOnly?: boolean },
): Promise<MoneyBillView[]> {
  const [accRows = [], billRows = []] = await ws.many([
    { sql: "SELECT id, name FROM money_accounts" },
    {
      sql: `SELECT *${opts?.digestOnly ? `, ${snoozeColumn}` : ""} FROM money_bills ${opts?.includeInactive ? "" : "WHERE status IN ('active', 'trial', 'paused')"}
            ORDER BY CASE status WHEN 'active' THEN 1 WHEN 'trial' THEN 2 WHEN 'paused' THEN 3 ELSE 4 END, next_due_date ASC`,
    },
  ]);
  const names = new Map(accRows.map((a) => [str(a.id), str(a.name)]));
  const today = todayInTz(settings.user.timezone || "UTC");
  const rows = opts?.digestOnly ? billRows.filter((row) => !digestDeferred(row, today)) : billRows;
  return rows.map((r) => billView(r, names, today));
}

// Pay, skip, snooze and edit must claim the same observed version of the bill schedule.
// Otherwise an edit, snooze or skip that read the previous cycle could undo a committed advance.
function billOccurrence(row: Row): Stmt {
  return {
    sql: "EXISTS (SELECT 1 FROM money_bills WHERE id = ? AND next_due_date = ? AND revision = ?)",
    args: [str(row.id), str(row.next_due_date), num(row.revision)],
  };
}

async function readBill(ws: Db, id: string): Promise<Row> {
  const row = await ws.one("SELECT * FROM money_bills WHERE id = ?", [id]);
  if (!row) throw new HttpError(404, "not_found", `Bill ${id} was not found.`);
  return row;
}

async function lostBillClaim(ws: Db, id: string, err: unknown, expectedDue?: string): Promise<Row> {
  if (!(err instanceof DbError && err.guard)) throw err;
  // Only a request bound to an old displayed date can truthfully be acknowledged as stale.
  if (expectedDue) {
    const current = await readBill(ws, id);
    if (str(current.next_due_date) !== expectedDue) return current;
  }
  throw new HttpError(409, "bill_changed", `Bill ${id} or its payment details changed. Review it before trying again.`);
}

async function changeBill(
  ws: Db,
  row: Row,
  update: Stmt,
  audit: Stmt,
  expectedDue?: string,
  options?: { preserveSchedule?: boolean; invalidateEstimates?: boolean; deferUntil?: string | undefined },
) {
  try {
    const writes = [update, audit];
    // Only unrelated edits may carry a valid payment head to the new revision.
    // Skip, snooze and manual schedule changes break the chain even within one second.
    const revision = num(row.revision);
    writes.push(
      options?.preserveSchedule
        ? {
            sql: `UPDATE money_meta SET value = ? || substr(value, instr(value, ':'))
                  WHERE key = ? AND value = ? || (
                    SELECT id FROM money_transactions WHERE bill_id = ? AND deleted_at IS NULL
                    ORDER BY created_at DESC, rowid DESC LIMIT 1
                  )`,
            args: [String(revision + 1), `bill-head:${row.id}`, `${revision}:`, str(row.id)],
          }
        : {
            sql: "INSERT INTO money_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            args: [`bill-head:${row.id}`, `${revision + 1}:invalidated`],
          },
    );
    if (options?.deferUntil) {
      // One marker per bill. Any later revision (edit, payment, skip, undo) supersedes it.
      writes.push({
        sql: "INSERT INTO money_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        args: [
          `bill-snooze:${row.id}`,
          `${options.deferUntil}:${num(row.revision) + 1}:${row.next_due_date}:${row.created_at}`,
        ],
      });
    }
    if (options?.invalidateEstimates) {
      // A manual change supersedes all older undo hints, even if the value later changes back.
      writes.push({
        sql: `DELETE FROM money_meta WHERE key IN (
                SELECT 'bill-estimate:' || tx_id FROM money_domain_receipts
                WHERE operation = 'bill_payment' AND target_id = ?
              )`,
        args: [str(row.id)],
      });
    }
    const [updated] = await ws.tx(writes, billOccurrence(row));
    if (!updated?.[0]) throw new Error("Bill update did not return the claimed row.");
    return { row: updated[0], already_handled: false };
  } catch (err) {
    return { row: await lostBillClaim(ws, str(row.id), err, expectedDue), already_handled: true };
  }
}

export async function saveBill(
  ws: Db,
  settings: Settings,
  input: {
    id?: unknown;
    name?: unknown;
    category?: unknown;
    amount_kind?: unknown;
    expected_amount_minor?: unknown;
    expected_amount?: unknown;
    amount_minor?: unknown;
    amount?: unknown;
    account?: unknown;
    account_id?: unknown;
    pay_to_account?: unknown;
    pay_to_account_id?: unknown;
    cycle?: unknown;
    due_day?: unknown;
    soft_due_day?: unknown;
    soft_days_before?: unknown;
    next_due_date?: unknown;
    auto_pay?: unknown;
    status?: unknown;
    remind_days_before?: unknown;
    notes?: unknown;
  },
  actor = "web",
): Promise<MoneyBillView> {
  const idStr = typeof input.id === "string" ? input.id.trim() : "";
  const accounts = await listAccounts(ws, { includeArchived: true });
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const today = todayInTz(settings.user.timezone || "UTC");
  const existing = idStr ? await ws.one("SELECT * FROM money_bills WHERE id = ?", [idStr]) : undefined;
  if (idStr && !existing) throw new HttpError(404, "not_found", `Bill ${idStr} was not found.`);

  const name = input.name !== undefined ? checkText(input.name, "name", 120, true) : existing ? str(existing.name) : "";
  if (!name) throw new HttpError(422, "invalid", "name is required.");

  const category =
    input.category !== undefined
      ? checkText(input.category, "category", 60) || "Utilities & Bills"
      : existing
        ? str(existing.category) || "Utilities & Bills"
        : "Utilities & Bills";

  let amountKind: "fixed" | "variable";
  if (input.amount_kind !== undefined) {
    const rawKind = String(input.amount_kind ?? "")
      .trim()
      .toLowerCase();
    if (rawKind !== "fixed" && rawKind !== "variable") {
      throw new HttpError(422, "invalid", "amount_kind must be 'fixed' or 'variable'.");
    }
    amountKind = rawKind;
  } else {
    amountKind = existing && str(existing.amount_kind) === "variable" ? "variable" : "fixed";
  }

  const hasAmount =
    (input.expected_amount_minor !== undefined &&
      input.expected_amount_minor !== null &&
      input.expected_amount_minor !== "") ||
    (input.amount_minor !== undefined && input.amount_minor !== null && input.amount_minor !== "") ||
    (input.expected_amount !== undefined && input.expected_amount !== null && input.expected_amount !== "") ||
    (input.amount !== undefined && input.amount !== null && input.amount !== "");
  const expectedMinor = hasAmount
    ? parseMinor(
        input.expected_amount_minor ?? input.amount_minor,
        input.expected_amount ?? input.amount,
        "expected_amount",
        { allowZero: amountKind === "variable" },
      )
    : existing
      ? num(existing.expected_amount_minor)
      : amountKind === "variable"
        ? 0
        : (() => {
            throw new HttpError(422, "invalid", "expected_amount is required for fixed bills.");
          })();
  if (amountKind === "fixed" && expectedMinor <= 0) {
    throw new HttpError(422, "invalid", "expected_amount must be greater than zero for fixed bills.");
  }

  const cycle = (
    input.cycle !== undefined
      ? String(input.cycle ?? "monthly")
          .trim()
          .toLowerCase()
      : existing
        ? str(existing.cycle) || "monthly"
        : "monthly"
  ) as MoneyBillCycle;
  if (!(MONEY_BILL_CYCLES as readonly string[]).includes(cycle)) {
    throw new HttpError(422, "invalid", `cycle must be one of: ${MONEY_BILL_CYCLES.join(", ")}.`);
  }

  const status = (
    input.status !== undefined
      ? String(input.status ?? "active")
          .trim()
          .toLowerCase()
      : existing
        ? str(existing.status) || "active"
        : "active"
  ) as MoneyBillStatus;
  if (!(MONEY_BILL_STATUSES as readonly string[]).includes(status)) {
    throw new HttpError(422, "invalid", `status must be one of: ${MONEY_BILL_STATUSES.join(", ")}.`);
  }

  let nextDueDate =
    input.next_due_date !== undefined
      ? String(input.next_due_date ?? "").trim()
      : existing
        ? str(existing.next_due_date)
        : "";
  let dueDay =
    input.due_day !== undefined && input.due_day !== null && input.due_day !== ""
      ? Number(input.due_day)
      : existing
        ? num(existing.due_day)
        : 0;
  if (input.next_due_date !== undefined && nextDueDate) {
    if (!isValidIsoDate(nextDueDate)) throw new HttpError(422, "invalid", "next_due_date must be YYYY-MM-DD.");
    if (input.due_day === undefined || input.due_day === null || input.due_day === "") {
      dueDay = Number(nextDueDate.slice(8, 10));
    }
  } else if (existing && nextDueDate) {
    // PATCH without next_due_date: if due_day actually changed, adjust day inside the bill's existing cycle month!
    if (input.due_day !== undefined && input.due_day !== null && input.due_day !== "") {
      if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
        throw new HttpError(422, "invalid", "due_day must be 1..31.");
      }
      if (dueDay !== num(existing.due_day)) {
        nextDueDate = clampDateForMonth(monthOf(nextDueDate), dueDay);
      }
    }
  } else if (input.due_day !== undefined || !nextDueDate) {
    if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
      throw new HttpError(422, "invalid", "Provide due_day (1..31) or next_due_date (YYYY-MM-DD).");
    }
    const thisMonthDue = clampDateForMonth(monthOf(today), dueDay);
    nextDueDate = thisMonthDue >= today ? thisMonthDue : clampDateForMonth(addMonths(monthOf(today), 1), dueDay);
  }
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
    throw new HttpError(422, "invalid", "due_day must be 1..31.");
  }

  const existingSoftDay =
    existing && existing.soft_due_day !== null && existing.soft_due_day !== undefined
      ? num(existing.soft_due_day)
      : null;
  const existingSoftBefore =
    existing && existing.soft_days_before !== null && existing.soft_days_before !== undefined
      ? num(existing.soft_days_before)
      : null;

  let softDueDay =
    input.soft_due_day === undefined
      ? existingSoftDay
      : input.soft_due_day === null || input.soft_due_day === ""
        ? null
        : Number(input.soft_due_day);
  if (softDueDay !== null && (!Number.isInteger(softDueDay) || softDueDay < 1 || softDueDay > 31)) {
    throw new HttpError(422, "invalid", "soft_due_day must be 1..31.");
  }
  let softDaysBefore =
    input.soft_days_before === undefined
      ? existingSoftBefore
      : input.soft_days_before === null || input.soft_days_before === ""
        ? null
        : Number(input.soft_days_before);
  if (softDaysBefore !== null && (!Number.isInteger(softDaysBefore) || softDaysBefore < 1 || softDaysBefore > 30)) {
    throw new HttpError(422, "invalid", "soft_days_before must be 1..30.");
  }
  // Switching soft-due mode on PATCH clears the mutually exclusive sibling field
  if (input.soft_due_day !== undefined && softDueDay !== null && input.soft_days_before === undefined) {
    softDaysBefore = null;
  } else if (input.soft_days_before !== undefined && softDaysBefore !== null && input.soft_due_day === undefined) {
    softDueDay = null;
  }
  const nextSoftDueDate = computeSoftDueDate(nextDueDate, softDueDay, softDaysBefore);

  let accountId: string | null = existing?.account_id ? str(existing.account_id) : null;
  if (input.account_id !== undefined || input.account !== undefined) {
    const accRef = String(input.account_id ?? input.account ?? "").trim();
    if (!accRef) {
      accountId = null;
    } else {
      const acc = resolveAccountFromList(accounts, accRef);
      if (!acc) throw new HttpError(422, "invalid", `Active account '${accRef}' was not found.`);
      accountId = acc.id;
    }
  }

  let payToAccountId: string | null = existing?.pay_to_account_id ? str(existing.pay_to_account_id) : null;
  if (input.pay_to_account_id !== undefined || input.pay_to_account !== undefined) {
    const payToRef = String(input.pay_to_account_id ?? input.pay_to_account ?? "").trim();
    if (!payToRef) {
      payToAccountId = null;
    } else {
      const toAcc = resolveAccountFromList(accounts, payToRef);
      if (!toAcc) throw new HttpError(422, "invalid", `Active destination account '${payToRef}' was not found.`);
      payToAccountId = toAcc.id;
    }
  }
  if (payToAccountId && accountId && payToAccountId === accountId) {
    throw new HttpError(422, "invalid", "Pay-from account and destination account cannot be the same.");
  }

  let remindDays = existing ? num(existing.remind_days_before) : 3;
  if (input.remind_days_before !== undefined && input.remind_days_before !== null && input.remind_days_before !== "") {
    const n = Number(input.remind_days_before);
    if (!Number.isInteger(n) || n < 0 || n > 30) {
      throw new HttpError(422, "invalid", "remind_days_before must be a whole number from 0 to 30.");
    }
    remindDays = n;
  }

  const autoPay =
    input.auto_pay !== undefined ? (input.auto_pay === true ? 1 : 0) : existing ? num(existing.auto_pay) : 0;
  const notes = input.notes !== undefined ? checkText(input.notes, "notes", 500) : existing ? str(existing.notes) : "";
  const at = now();

  if (idStr && existing) {
    const result = await changeBill(
      ws,
      existing,
      {
        sql: `UPDATE money_bills
       SET name = ?, category = ?, amount_kind = ?, expected_amount_minor = ?, account_id = ?, pay_to_account_id = ?,
           cycle = ?, due_day = ?, soft_due_day = ?, soft_days_before = ?, next_due_date = ?, next_soft_due_date = ?,
           auto_pay = ?, status = ?, remind_days_before = ?, notes = ?, revision = revision + 1, updated_at = ?
       WHERE id = ? RETURNING *`,
        args: [
          name,
          category,
          amountKind,
          expectedMinor,
          accountId,
          payToAccountId,
          cycle,
          dueDay,
          softDueDay,
          softDaysBefore,
          nextDueDate,
          nextSoftDueDate,
          autoPay,
          status,
          remindDays,
          notes,
          at,
          idStr,
        ],
      },
      moneyAuditStatement("bill", idStr, actor, "update", `Updated bill ${name}`, at),
      undefined,
      {
        preserveSchedule:
          status === existing.status &&
          cycle === existing.cycle &&
          dueDay === num(existing.due_day) &&
          softDueDay === existingSoftDay &&
          softDaysBefore === existingSoftBefore &&
          nextDueDate === existing.next_due_date &&
          nextSoftDueDate === existing.next_soft_due_date,
        invalidateEstimates:
          expectedMinor !== num(existing.expected_amount_minor) || amountKind !== str(existing.amount_kind),
      },
    );
    return billView(result.row, names, today);
  }

  const id = await nextMoneyId(ws, "BL", "money_bills", 3);
  await ws.run(
    `INSERT INTO money_bills
       (id, name, category, amount_kind, expected_amount_minor, currency, account_id, pay_to_account_id,
        cycle, due_day, soft_due_day, soft_days_before, next_due_date, next_soft_due_date, auto_pay, status,
        remind_days_before, notes, revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [
      id,
      name,
      category,
      amountKind,
      expectedMinor,
      (settings.money?.currency || "BDT").toUpperCase(),
      accountId,
      payToAccountId,
      cycle,
      dueDay,
      softDueDay,
      softDaysBefore,
      nextDueDate,
      nextSoftDueDate,
      autoPay,
      status,
      remindDays,
      notes,
      at,
      at,
    ],
  );
  await logMoneyAudit(
    ws,
    "bill",
    id,
    actor,
    "create",
    `Created bill ${name} (${formatMinor(expectedMinor, settings.money?.currency || "BDT")}, due ${nextDueDate}${nextSoftDueDate ? `, soft ${nextSoftDueDate}` : ""})`,
  );
  const row = await ws.one("SELECT * FROM money_bills WHERE id = ?", [id]);
  return billView(row ?? {}, names, today);
}

export async function deleteBill(ws: Db, id: string, actor = "web"): Promise<void> {
  const existing = await ws.one("SELECT name FROM money_bills WHERE id = ?", [id]);
  if (!existing) throw new HttpError(404, "not_found", `Bill ${id} was not found.`);
  await ws.run("DELETE FROM money_bills WHERE id = ?", [id]);
  await logMoneyAudit(ws, "bill", id, actor, "delete", `Deleted bill ${str(existing.name)}`);
}

/** Pays a bill (transfer if credit card, expense otherwise), detects price jumps, and advances next due + soft dates. */
export async function payBill(
  ws: Db,
  settings: Settings,
  id: string,
  input?: {
    amount_minor?: unknown;
    amount?: unknown;
    account?: unknown;
    account_id?: unknown;
    occurred_on?: unknown;
    note?: unknown;
    skip?: unknown;
    expected_due_date?: string | undefined;
    op_id?: unknown;
  },
  actor = "web",
): Promise<{
  bill: MoneyBillView;
  transaction_id: string | null;
  price_jump_pct: number | null;
  already_handled?: boolean;
}> {
  if (
    input?.expected_due_date !== undefined &&
    (typeof input.expected_due_date !== "string" || !isValidIsoDate(input.expected_due_date))
  ) {
    throw new HttpError(422, "invalid", "expected_due_date must be YYYY-MM-DD.");
  }
  const row = await readBill(ws, id);
  const accounts = await listAccounts(ws, { includeArchived: true });
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const today = todayInTz(settings.user.timezone || "UTC");
  const view = (r: Row) => billView(r, names, today);
  const stale = (r: Row) => ({
    bill: view(r),
    transaction_id: null,
    price_jump_pct: null,
    already_handled: true,
  });
  // Keys name completed payments, not the bill's present defaults or its next occurrence.
  const opId = input?.skip === true ? null : moneyOpId(input?.op_id);
  if (opId) {
    const prior = await ws.one("SELECT id FROM money_transactions WHERE op_id = ?", [opId]);
    if (prior) {
      const tx = str(prior.id);
      await requireCompletedLink(ws, tx, { operation: "bill_payment", target: id });
      return { bill: view(await readBill(ws, id)), transaction_id: tx, price_jump_pct: null };
    }
  }
  if (str(row.status) === "cancelled") {
    throw new HttpError(409, "cancelled", `Bill ${id} (${str(row.name)}) is cancelled.`);
  }
  if (input?.expected_due_date && str(row.next_due_date) !== input.expected_due_date) return stale(row);

  const cycle = str(row.cycle) || "monthly";
  const dueDay = num(row.due_day) || 1;
  const softDueDay = row.soft_due_day === null || row.soft_due_day === undefined ? null : num(row.soft_due_day);
  const softDaysBefore =
    row.soft_days_before === null || row.soft_days_before === undefined ? null : num(row.soft_days_before);

  const nextDue = advanceDateByCycle(str(row.next_due_date), cycle, dueDay);
  const nextSoft = computeSoftDueDate(nextDue, softDueDay, softDaysBefore);
  if (input?.skip === true) {
    const at = now();
    const result = await changeBill(
      ws,
      row,
      {
        sql: "UPDATE money_bills SET next_due_date = ?, next_soft_due_date = ?, revision = revision + 1, updated_at = ? WHERE id = ? RETURNING *",
        args: [nextDue, nextSoft, at, id],
      },
      moneyAuditStatement("bill", id, actor, "skip", `Skipped ${str(row.name)} cycle -> next due ${nextDue}`, at),
      input.expected_due_date,
    );
    if (result.already_handled) return stale(result.row);
    return { bill: view(result.row), transaction_id: null, price_jump_pct: null };
  }

  const hasAmount =
    (input?.amount_minor !== undefined && input.amount_minor !== null && input.amount_minor !== "") ||
    (input?.amount !== undefined && input.amount !== null && input.amount !== "");
  const amountMinor = hasAmount
    ? parseMinor(input?.amount_minor, input?.amount, "amount")
    : num(row.expected_amount_minor);
  if (amountMinor <= 0) {
    throw new HttpError(422, "invalid", "Variable bill has no expected amount — specify the amount paid.");
  }

  const payToId = row.pay_to_account_id ? str(row.pay_to_account_id) : null;
  const accountRef =
    input?.account_id !== undefined
      ? String(input.account_id ?? "").trim()
      : input?.account !== undefined
        ? String(input.account ?? "").trim()
        : String(row.account_id ?? "").trim();
  if (payToId && !accountRef) {
    throw new HttpError(
      422,
      "invalid",
      `Bill '${str(row.name)}' transfers to ${names.get(payToId) ?? payToId} and requires a pay-from account.`,
    );
  }

  const prevPaidRow =
    row.last_paid_amount_minor !== null && row.last_paid_amount_minor !== undefined
      ? num(row.last_paid_amount_minor)
      : null;
  const prevPaid = prevPaidRow !== null ? prevPaidRow : num(row.expected_amount_minor);
  const priceJumpPct =
    prevPaid > 0 && Math.abs(amountMinor - prevPaid) / prevPaid >= 0.15
      ? Math.round(((amountMinor - prevPaid) / prevPaid) * 100)
      : null;

  const nextExpected = str(row.amount_kind) === "variable" ? amountMinor : num(row.expected_amount_minor);
  let txRes: Awaited<ReturnType<typeof logDomainTransaction>>;
  try {
    txRes = await logDomainTransaction(
      ws,
      settings,
      {
        kind: payToId ? "transfer" : "expense",
        amount_minor: amountMinor,
        account: accountRef || undefined,
        to_account_id: payToId ?? undefined,
        category: payToId ? "Credit Card Payment" : str(row.category) || "Utilities & Bills",
        merchant: str(row.name),
        note: checkText(input?.note, "note", 300) || `Bill payment: ${str(row.name)}`,
        occurred_on: input?.occurred_on,
        op_id: opId,
      },
      {
        operation: "bill_payment",
        target: id,
        guard: billOccurrence(row),
        advance: (at) => ({
          sql: `UPDATE money_bills
                SET prev_paid_amount_minor = ?, last_paid_amount_minor = ?, expected_amount_minor = ?,
                    next_due_date = ?, next_soft_due_date = ?, revision = revision + 1, updated_at = ?
                WHERE id = ? RETURNING *`,
          args: [prevPaidRow, amountMinor, nextExpected, nextDue, nextSoft, at, id],
        }),
        audit: (at) =>
          moneyAuditStatement(
            "bill",
            id,
            actor,
            "pay",
            `Paid ${str(row.name)} ${formatMinor(amountMinor, str(row.currency) || "BDT")} -> next due ${nextDue}`,
            at,
          ),
      },
      actor,
      accounts,
    );
  } catch (err) {
    return stale(await lostBillClaim(ws, id, err, input?.expected_due_date));
  }
  return {
    bill: view(txRes.advancedParent ?? (await readBill(ws, id))),
    transaction_id: txRes.transaction.id,
    price_jump_pct: txRes.deduped ? null : priceJumpPct,
  };
}

/** Move only the soft reminder before the deadline; on or after it, defer only the digest. */
export async function snoozeBill(
  ws: Db,
  settings: Settings,
  id: string,
  days = 2,
  actor = "web",
  expectedDueDate?: string,
): Promise<{ bill: MoneyBillView; already_handled?: boolean; deferUntil?: string }> {
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    throw new HttpError(422, "invalid", "days must be a whole number between 1 and 30.");
  }
  const row = await ws.one(`SELECT *, ${snoozeColumn} FROM money_bills WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, "not_found", `Bill ${id} was not found.`);
  if (str(row.status) === "cancelled") {
    throw new HttpError(409, "cancelled", `Bill ${id} (${str(row.name)}) is cancelled.`);
  }
  const accounts = await listAccounts(ws, { includeArchived: true });
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const today = todayInTz(settings.user.timezone || "UTC");
  if (expectedDueDate && (str(row.next_due_date) !== expectedDueDate || digestDeferred(row, today))) {
    return { bill: billView(row, names, today), already_handled: true };
  }

  const hardDue = str(row.next_due_date);
  const deferUntil = today >= hardDue ? addCalendarDays(today, days) : undefined;
  let nextSoft = row.next_soft_due_date ? str(row.next_soft_due_date) : null;
  if (!deferUntil) {
    const base = nextSoft && nextSoft >= today ? nextSoft : today;
    nextSoft = addCalendarDays(base, days);
    if (nextSoft > hardDue) nextSoft = hardDue;
  }

  const at = now();
  const result = await changeBill(
    ws,
    row,
    {
      sql: "UPDATE money_bills SET next_soft_due_date = ?, revision = revision + 1, updated_at = ? WHERE id = ? RETURNING *",
      args: [nextSoft, at, id],
    },
    moneyAuditStatement(
      "bill",
      id,
      actor,
      "snooze",
      `Snoozed ${str(row.name)} reminder until ${deferUntil ?? nextSoft}`,
      at,
    ),
    expectedDueDate,
    { deferUntil },
  );
  const bill = billView(result.row, names, today);
  if (result.already_handled) return { bill, already_handled: true };
  return deferUntil ? { bill, deferUntil } : { bill };
}

// ---- Flexible Planned Expenses (Date TBD, EMIs, Optional Personal Task/Reminder Link) ----

export function plannedView(r: Row, accountNames: Map<string, string>): MoneyPlannedExpenseView {
  const est = num(r.estimated_minor);
  const paid = num(r.paid_minor);
  const accId = r.account_id ? str(r.account_id) : null;
  return {
    id: str(r.id),
    title: str(r.title),
    category: str(r.category) || "Other",
    estimated_minor: est,
    paid_minor: paid,
    remaining_minor: Math.max(0, est - paid),
    actual_minor: r.actual_minor === null || r.actual_minor === undefined ? null : num(r.actual_minor),
    currency: str(r.currency) || "BDT",
    target_month: r.target_month ? str(r.target_month) : null,
    due_date: r.due_date ? str(r.due_date) : null,
    account_id: accId,
    account_name: accId ? (accountNames.get(accId) ?? accId) : "",
    emi_group_id: r.emi_group_id ? str(r.emi_group_id) : null,
    emi_index: r.emi_index === null || r.emi_index === undefined ? null : num(r.emi_index),
    emi_total: r.emi_total === null || r.emi_total === undefined ? null : num(r.emi_total),
    task_id: r.task_id ? str(r.task_id) : null,
    reminder_id: r.reminder_id ? str(r.reminder_id) : null,
    status: (str(r.status) || "planned") as MoneyPlannedStatus,
    notes: str(r.notes),
    tags: parseJsonStrings(r.tags_json),
    revision: num(r.revision) || 1,
    created_at: str(r.created_at),
    updated_at: str(r.updated_at),
  };
}

export async function listPlannedExpenses(
  ws: Db,
  opts?: { month?: string | undefined; includeClosed?: boolean | undefined },
): Promise<MoneyPlannedExpenseView[]> {
  const where: string[] = [];
  const args: string[] = [];
  if (!opts?.includeClosed) where.push("status IN ('planned', 'partial')");
  if (opts?.month && isValidYearMonth(opts.month)) {
    where.push("target_month = ?");
    args.push(opts.month);
  }
  const [accRows = [], peRows = []] = await ws.many([
    { sql: "SELECT id, name FROM money_accounts" },
    {
      sql: `SELECT * FROM money_planned_expenses ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
            ORDER BY CASE WHEN target_month IS NULL THEN 1 ELSE 0 END, target_month ASC,
                     CASE WHEN due_date IS NULL THEN 1 ELSE 0 END, due_date ASC, created_at DESC`,
      args,
    },
  ]);
  const names = new Map(accRows.map((a) => [str(a.id), str(a.name)]));
  return peRows.map((r) => plannedView(r, names));
}

async function readPlan(ws: Db, id: string): Promise<Row> {
  const row = await ws.one("SELECT * FROM money_planned_expenses WHERE id = ?", [id]);
  if (!row) throw new HttpError(404, "not_found", `Planned expense ${id} was not found.`);
  return row;
}

function planRevision(row: Row): Stmt {
  return {
    sql: "(SELECT revision FROM money_planned_expenses WHERE id = ?) = ?",
    args: [str(row.id), num(row.revision)],
  };
}

function planChanged(id: string) {
  return new HttpError(
    409,
    "plan_changed",
    `Planned expense ${id} or its linked records changed. Review it and retry.`,
  );
}

// Reuse the ordinary task/reminder transitions (including history and recurrence), but commit them
// with the plan. A deleted/closed link needs no work. Do not overwrite a concurrent edit or reopen.
async function planTransition(
  ws: Db,
  row: Row,
  action: "complete" | "drop" | null,
  actor: string,
  tz: string,
  claim = planRevision(row),
) {
  const claims = [claim];
  const writes: Stmt[] = [];
  let closedTaskId: string | null = null;
  if (action && row.task_id) {
    const taskId = str(row.task_id);
    const task = await ws.one("SELECT * FROM tasks WHERE id = ?", [taskId]);
    claims.push({ sql: "(SELECT revision FROM tasks WHERE id = ?) IS ?", args: [taskId, task?.revision ?? null] });
    if (task && ACTIVE.includes(str(task.status))) {
      writes.push(...taskStatusWrites(task, action, actor === "web" ? "web" : "bot", undefined, tz));
      if (action === "drop" || !task.repeat_rule) closedTaskId = taskId;
    }
  }
  if (action && row.reminder_id) {
    const reminderId = str(row.reminder_id);
    const rem = await ws.one(`${REMINDER_WITH_ANCHOR} WHERE id = ?`, [reminderId]);
    if (rem) {
      claims.push({
        sql: "EXISTS (SELECT 1 FROM reminders WHERE id = ? AND remind_at = ? AND repeat_rule = ? AND done_at IS ?)",
        args: [reminderId, str(rem.remind_at), str(rem.repeat_rule), rem.done_at ?? null],
      });
      writes.push(...reminderCompletionWrites(rem, tz));
    } else {
      claims.push({ sql: "NOT EXISTS (SELECT 1 FROM reminders WHERE id = ?)", args: [reminderId] });
    }
  }
  return {
    guard: { sql: claims.map((c) => c.sql).join(" AND "), args: claims.flatMap((c) => c.args ?? []) },
    writes,
    closedTaskId,
  };
}

async function changePlan(ws: Db, id: string, guard: Stmt, update: Stmt, otherWrites: Stmt[]) {
  try {
    const [updated] = await ws.tx([update, ...otherWrites], guard);
    if (!updated?.[0]) throw new Error("Plan update did not return the claimed row.");
    return updated[0];
  } catch (err) {
    if (err instanceof DbError && err.guard) throw planChanged(id);
    throw err;
  }
}

export async function savePlannedExpense(
  ws: Db,
  settings: Settings,
  input: {
    id?: unknown;
    title?: unknown;
    category?: unknown;
    estimated_minor?: unknown;
    estimated?: unknown;
    amount_minor?: unknown;
    amount?: unknown;
    target_month?: unknown;
    due_date?: unknown;
    account?: unknown;
    account_id?: unknown;
    emi_months?: unknown;
    create_task?: unknown;
    create_reminder_at?: unknown;
    notes?: unknown;
    tags?: unknown;
    status?: unknown;
  },
  actor = "web",
): Promise<{
  planned: MoneyPlannedExpenseView;
  emi_created?: MoneyPlannedExpenseView[];
  task_id?: string;
  reminder_id?: string;
}> {
  if (input.status !== undefined) {
    throw new HttpError(422, "invalid", "Plan status is not editable. Use the payment or cancel action.");
  }
  const idStr = typeof input.id === "string" ? input.id.trim() : "";
  const accounts = await listAccounts(ws, { includeArchived: true });
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const existing = idStr ? await readPlan(ws, idStr) : undefined;

  const title =
    input.title !== undefined ? checkText(input.title, "title", 140, true) : existing ? str(existing.title) : "";
  if (!title) throw new HttpError(422, "invalid", "title is required.");

  const category =
    input.category !== undefined
      ? checkText(input.category, "category", 60) || "Other"
      : existing
        ? str(existing.category) || "Other"
        : "Other";

  const hasAmount =
    (input.estimated_minor !== undefined && input.estimated_minor !== null && input.estimated_minor !== "") ||
    (input.amount_minor !== undefined && input.amount_minor !== null && input.amount_minor !== "") ||
    (input.estimated !== undefined && input.estimated !== null && input.estimated !== "") ||
    (input.amount !== undefined && input.amount !== null && input.amount !== "");
  const estimatedMinor = hasAmount
    ? parseMinor(input.estimated_minor ?? input.amount_minor, input.estimated ?? input.amount, "estimated_amount")
    : existing
      ? num(existing.estimated_minor)
      : (() => {
          throw new HttpError(422, "invalid", "estimated_amount is required.");
        })();

  const dueDate =
    input.due_date === undefined
      ? existing?.due_date
        ? str(existing.due_date)
        : null
      : typeof input.due_date === "string" && input.due_date.trim()
        ? input.due_date.trim()
        : null;
  if (dueDate && !isValidIsoDate(dueDate)) throw new HttpError(422, "invalid", "due_date must be YYYY-MM-DD.");

  let targetMonth =
    input.target_month === undefined
      ? existing?.target_month
        ? str(existing.target_month)
        : null
      : typeof input.target_month === "string" && input.target_month.trim()
        ? input.target_month.trim()
        : null;
  if (targetMonth && !isValidYearMonth(targetMonth)) {
    throw new HttpError(422, "invalid", "target_month must be YYYY-MM.");
  }
  if (input.due_date !== undefined && dueDate && input.target_month === undefined) {
    const existingDue = existing?.due_date ? str(existing.due_date) : null;
    const existingTarget = existing?.target_month ? str(existing.target_month) : null;
    if (!existingTarget || (existingDue && existingTarget === monthOf(existingDue))) {
      targetMonth = monthOf(dueDate);
    }
  }
  if (!targetMonth && dueDate) targetMonth = monthOf(dueDate);

  let accountId: string | null = existing?.account_id ? str(existing.account_id) : null;
  if (input.account_id !== undefined || input.account !== undefined) {
    const accRef = String(input.account_id ?? input.account ?? "").trim();
    if (!accRef) {
      accountId = null;
    } else {
      const acc = resolveAccountFromList(accounts, accRef);
      if (!acc) throw new HttpError(422, "invalid", `Active account '${accRef}' was not found.`);
      accountId = acc.id;
    }
  }

  const notes = input.notes !== undefined ? checkText(input.notes, "notes", 500) : existing ? str(existing.notes) : "";
  const tags =
    input.tags !== undefined ? normalizeTags(input.tags) : existing ? parseJsonStrings(existing.tags_json) : [];
  const at = now();
  const currency = (settings.money?.currency || "BDT").toUpperCase();

  if (idStr && existing) {
    if (
      hasAmount &&
      estimatedMinor !== num(existing.estimated_minor) &&
      existing.status === "partial" &&
      estimatedMinor <= num(existing.paid_minor)
    ) {
      throw new HttpError(
        422,
        "estimate_covered",
        "An open plan's estimate must stay above the amount already paid. Leave the estimate unchanged and use the payment action to finalize it when you record the last payment.",
      );
    }
    const row = await changePlan(
      ws,
      idStr,
      planRevision(existing),
      {
        sql: `UPDATE money_planned_expenses
       SET title = ?, category = ?, estimated_minor = ?, target_month = ?, due_date = ?, account_id = ?,
           notes = ?, tags_json = ?, revision = revision + 1, updated_at = ?
       WHERE id = ? RETURNING *`,
        args: [
          title,
          category,
          estimatedMinor,
          targetMonth,
          dueDate,
          accountId,
          notes,
          JSON.stringify(tags),
          at,
          idStr,
        ],
      },
      [moneyAuditStatement("planned_expense", idStr, actor, "update", `Updated planned expense ${title}`, at)],
    );
    return { planned: plannedView(row, names) };
  }

  const emiMonths =
    input.emi_months !== undefined && input.emi_months !== null && input.emi_months !== ""
      ? Number(input.emi_months)
      : 1;
  if (!Number.isInteger(emiMonths) || emiMonths < 1 || emiMonths > 60) {
    throw new HttpError(422, "invalid", "emi_months must be 1..60.");
  }
  if (emiMonths > 1 && estimatedMinor < emiMonths) {
    throw new HttpError(422, "invalid", "Estimated amount is too small to split across that many EMI months.");
  }

  // Validate reminder timestamp BEFORE creating any linked task so we never orphan a task on 422!
  const reminderAt =
    typeof input.create_reminder_at === "string" && input.create_reminder_at.trim()
      ? input.create_reminder_at.trim()
      : null;
  if (reminderAt) {
    localDateTimeToUtcIso(reminderAt, settings.user.timezone || "UTC");
  }

  const taskActor = actor === "web" ? "web" : "bot";
  let linkedTaskId: string | null = null;
  if (input.create_task === true) {
    const taskDue = dueDate ?? (targetMonth ? clampDateForMonth(targetMonth, 1) : null);
    const createdTask = await addTask(
      ws,
      {
        title: `${title} (~${formatMinor(estimatedMinor, currency)})`,
        scope: "personal",
        due_date: taskDue,
        notes: notes || `Planned expense${targetMonth ? ` for ${targetMonth}` : ""}`,
      },
      taskActor,
      linkedPlanUnit(currency),
    );
    linkedTaskId = createdTask.id;
  }
  let linkedReminderId: string | null = null;
  if (reminderAt) {
    const rem = await addReminder(
      ws,
      settings.user.timezone || "UTC",
      {
        title: `Planned spend: ${title} (~${formatMinor(estimatedMinor, currency)})`,
        remind_at: reminderAt,
        task_id: linkedTaskId ?? undefined,
      },
      linkedPlanUnit(currency),
    );
    linkedReminderId = rem.id;
  }

  if (emiMonths > 1) {
    const startMonth = targetMonth ?? monthOf(todayInTz(settings.user.timezone || "UTC"));
    const emiGroupId = newGroupId("EMI");
    const ids = await allocMoneyIds(ws, "PE", "money_planned_expenses", emiMonths, 3);
    const perMonth = Math.floor(estimatedMinor / emiMonths);
    const remainder = estimatedMinor - perMonth * emiMonths;
    const stmts: Stmt[] = [];
    for (let i = 0; i < emiMonths; i++) {
      const m = addMonths(startMonth, i);
      const id = ids[i] as string;
      const amt = i === 0 ? perMonth + remainder : perMonth;
      const itemDue = dueDate ? clampDateForMonth(m, Number(dueDate.slice(8, 10))) : null;
      stmts.push({
        sql: `INSERT INTO money_planned_expenses
                (id, title, category, estimated_minor, paid_minor, currency, target_month, due_date, account_id,
                 emi_group_id, emi_index, emi_total, task_id, reminder_id, status, notes, tags_json, revision, created_at, updated_at)
              VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, 1, ?, ?)`,
        args: [
          id,
          `${title} (${i + 1}/${emiMonths})`,
          category,
          amt,
          currency,
          m,
          itemDue,
          accountId,
          emiGroupId,
          i + 1,
          emiMonths,
          i === 0 ? linkedTaskId : null,
          i === 0 ? linkedReminderId : null,
          notes,
          JSON.stringify(tags),
          at,
          at,
        ],
      });
    }
    // Single atomic transaction (2 subrequests total even for 60-month EMI!)
    await ws.tx(stmts);
    const rows = await ws.all("SELECT * FROM money_planned_expenses WHERE emi_group_id = ? ORDER BY emi_index ASC", [
      emiGroupId,
    ]);
    const created = rows.map((r) => plannedView(r, names));
    await logMoneyAudit(
      ws,
      "planned_expense",
      emiGroupId,
      actor,
      "create_emi",
      `Planned ${emiMonths}-month EMI for ${title} (${formatMinor(estimatedMinor, currency)})`,
    );
    return {
      planned: created[0] as MoneyPlannedExpenseView,
      emi_created: created,
      ...(linkedTaskId ? { task_id: linkedTaskId } : {}),
      ...(linkedReminderId ? { reminder_id: linkedReminderId } : {}),
    };
  }

  const id = await nextMoneyId(ws, "PE", "money_planned_expenses", 3);
  await ws.run(
    `INSERT INTO money_planned_expenses
       (id, title, category, estimated_minor, paid_minor, currency, target_month, due_date, account_id,
        task_id, reminder_id, status, notes, tags_json, revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, 1, ?, ?)`,
    [
      id,
      title,
      category,
      estimatedMinor,
      currency,
      targetMonth,
      dueDate,
      accountId,
      linkedTaskId,
      linkedReminderId,
      notes,
      JSON.stringify(tags),
      at,
      at,
    ],
  );
  await logMoneyAudit(
    ws,
    "planned_expense",
    id,
    actor,
    "create",
    `Planned ${title} (~${formatMinor(estimatedMinor, currency)}, ${targetMonth ?? "undated"})`,
  );
  const row = await ws.one("SELECT * FROM money_planned_expenses WHERE id = ?", [id]);
  return {
    planned: plannedView(row ?? {}, names),
    ...(linkedTaskId ? { task_id: linkedTaskId } : {}),
    ...(linkedReminderId ? { reminder_id: linkedReminderId } : {}),
  };
}

// Only the display label has the ledger's 120 UTF-16-unit limit. Keep the actual plan title and
// link intact, including the installment suffix; don't cut a supplementary character in half.
function planMerchant(row: Row): string {
  const title = str(row.title);
  if (title.length <= 120) return title;
  const installment = ` (${num(row.emi_index)}/${num(row.emi_total)})`;
  const suffix = row.emi_index && title.endsWith(installment) ? installment : "";
  let prefix = "";
  for (const c of title) {
    if (prefix.length + c.length + 1 + suffix.length > 120) break;
    prefix += c;
  }
  return `${prefix.trimEnd()}…${suffix}`;
}

export async function completePlannedExpense(
  ws: Db,
  settings: Settings,
  id: string,
  input?: {
    amount_minor?: unknown;
    amount?: unknown;
    account?: unknown;
    account_id?: unknown;
    occurred_on?: unknown;
    merchant?: unknown;
    note?: unknown;
    partial?: unknown;
    op_id?: unknown;
  },
  actor = "web",
): Promise<{
  planned: MoneyPlannedExpenseView;
  transaction_id: string | null;
  message?: string;
  variance_minor: number;
  closed_task_id: string | null;
}> {
  let row = await readPlan(ws, id);
  const accounts = await listAccounts(ws, { includeArchived: true });
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const result = (r: Row, tx: string | null, closedTask: string | null) => ({
    planned: plannedView(r, names),
    transaction_id: tx,
    variance_minor: num(r.paid_minor) - num(r.estimated_minor),
    closed_task_id: closedTask,
    ...(tx === null ? { message: "No additional payment was posted." } : {}),
  });

  // The key names a completed posting, not the plan's current defaults or open/closed status.
  const opId = moneyOpId(input?.op_id);
  const hasAmount =
    (input?.amount_minor !== undefined && input.amount_minor !== null && input.amount_minor !== "") ||
    (input?.amount !== undefined && input.amount !== null && input.amount !== "");
  const noMoneyKey = opId ? cashlessMoneyKey(opId) : null;
  async function replay() {
    if (!opId || !noMoneyKey) return null;
    const [posted, finalized] = await ws.many([
      { sql: "SELECT id FROM money_transactions WHERE op_id = ?", args: [opId] },
      { sql: "SELECT value FROM money_meta WHERE key = ?", args: [noMoneyKey] },
    ]);
    if (finalized?.[0]) {
      if (posted?.[0] || finalized[0].value !== id || hasAmount || input?.partial === true) throw unverifiedEffect(id);
      return result(await readPlan(ws, id), null, null);
    }
    if (!posted?.[0]) return null;
    const tx = str(posted[0].id);
    await requireCompletedLink(ws, tx, { operation: "plan_payment", target: id });
    return result(await readPlan(ws, id), tx, null);
  }
  const previous = await replay();
  if (previous) return previous;
  const explicit = hasAmount ? parseMinor(input?.amount_minor, input?.amount, "amount") : null;
  for (let attempt = 0; ; attempt++) {
    if (row.status === "paid") throw new HttpError(409, "already_paid", `Planned expense ${id} is already paid.`);
    if (row.status === "cancelled") throw new HttpError(409, "cancelled", `Planned expense ${id} is cancelled.`);
    const prevPaid = num(row.paid_minor);
    const est = num(row.estimated_minor);
    const remaining = Math.max(0, est - prevPaid);
    if (remaining === 0 && (row.status !== "partial" || explicit !== null || input?.partial === true)) {
      throw new HttpError(
        409,
        "nothing_remaining",
        `Planned expense ${id} is fully covered. Omit the amount and finalize without another payment.`,
      );
    }
    const amount = explicit ?? remaining;
    const nextPaid = prevPaid + amount;
    const partial = input?.partial === true && nextPaid < est;
    const transition = await planTransition(
      ws,
      row,
      partial ? null : "complete",
      actor,
      settings.user.timezone || "UTC",
    );
    // A historical partial can already be fully funded. Close it using its existing progress,
    // never a fabricated zero/full-estimate receipt. A keyed retry stays a read even after Undo.
    if (remaining === 0) {
      const at = now();
      if (opId && noMoneyKey) {
        const free = unusedMoneyOperation(opId);
        transition.guard.sql += ` AND ${free.sql}`;
        transition.guard.args.push(...(free.args ?? []));
        transition.writes.push({ sql: "INSERT INTO money_meta (key, value) VALUES (?, ?)", args: [noMoneyKey, id] });
      }
      try {
        const updated = await changePlan(
          ws,
          id,
          transition.guard,
          {
            sql: `UPDATE money_planned_expenses SET status = 'paid', actual_minor = paid_minor,
                revision = revision + 1, updated_at = ? WHERE id = ? RETURNING *`,
            args: [at, id],
          },
          [
            ...transition.writes,
            moneyAuditStatement(
              "planned_expense",
              id,
              actor,
              "finalize_covered",
              `Finalized ${str(row.title)} without an additional payment`,
              at,
            ),
          ],
        );
        return result(updated, null, transition.closedTaskId);
      } catch (err) {
        if (err instanceof HttpError && err.code === "plan_changed") {
          const won = await replay();
          if (won) return won;
        }
        throw err;
      }
    }
    const account = String(
      (input?.account_id !== undefined
        ? input.account_id
        : input?.account !== undefined
          ? input.account
          : row.account_id) ?? "",
    ).trim();
    try {
      const posted = await logDomainTransaction(
        ws,
        settings,
        {
          kind: "expense",
          amount_minor: amount,
          account: account || undefined,
          category: str(row.category) || "Other",
          merchant: checkText(input?.merchant, "merchant", 120) || planMerchant(row),
          note: checkText(input?.note, "note", 300) || str(row.notes) || `Planned expense: ${str(row.title)}`,
          tags: parseJsonStrings(row.tags_json),
          occurred_on: input?.occurred_on,
          op_id: opId,
        },
        {
          operation: "plan_payment",
          target: id,
          guard: transition.guard,
          advance: (at) => ({
            sql: `UPDATE money_planned_expenses SET paid_minor = ?, actual_minor = ?, status = ?,
                  revision = revision + 1, updated_at = ? WHERE id = ? RETURNING *`,
            args: [nextPaid, nextPaid, partial ? "partial" : "paid", at, id],
          }),
          linkedWrites: transition.writes,
          audit: (at) =>
            moneyAuditStatement(
              "planned_expense",
              id,
              actor,
              partial ? "partial_pay" : "paid",
              `${partial ? "Partially paid" : "Completed"} ${str(row.title)} (${formatMinor(amount, str(row.currency) || "BDT")})`,
              at,
            ),
        },
        actor,
        accounts,
      );
      return result(
        posted.advancedParent ?? (await readPlan(ws, id)),
        posted.transaction.id,
        posted.deduped ? null : transition.closedTaskId,
      );
    } catch (err) {
      if (!(err instanceof DbError && err.guard)) throw err;
      // Only rebase an explicit installment, once, after other progress. Don't reinterpret an
      // old final/default payment, changed terms, or a now-too-large partial as a fresh charge.
      if (attempt || !partial || explicit === null) throw planChanged(id);
      const fresh = await readPlan(ws, id);
      if (
        fresh.status !== "partial" ||
        num(fresh.paid_minor) <= prevPaid ||
        explicit > est - num(fresh.paid_minor) ||
        [
          "title",
          "estimated_minor",
          "account_id",
          "category",
          "currency",
          "notes",
          "tags_json",
          "target_month",
          "due_date",
          "task_id",
          "reminder_id",
        ].some((k) => fresh[k] !== row[k])
      ) {
        throw planChanged(id);
      }
      row = fresh;
    }
  }
}

export async function cancelPlannedExpense(
  ws: Db,
  id: string,
  actor = "web",
  tz = "UTC",
): Promise<MoneyPlannedExpenseView> {
  const row = await readPlan(ws, id);
  if (row.status === "paid") {
    throw new HttpError(409, "already_paid", `Planned expense ${id} is already paid and cannot be cancelled.`);
  }
  const accounts = await listAccounts(ws, { includeArchived: true });
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  if (row.status === "cancelled") return plannedView(row, names);
  const transition = await planTransition(ws, row, "drop", actor, tz);
  return plannedView(await dropPlan(ws, row, actor, transition), names);
}

async function dropPlan(ws: Db, row: Row, actor: string, transition: Awaited<ReturnType<typeof planTransition>>) {
  const id = str(row.id);
  const at = now();
  return changePlan(
    ws,
    id,
    transition.guard,
    {
      sql: "UPDATE money_planned_expenses SET status = 'cancelled', revision = revision + 1, updated_at = ? WHERE id = ? RETURNING *",
      args: [at, id],
    },
    [
      ...transition.writes,
      moneyAuditStatement("planned_expense", id, actor, "cancel", `Cancelled planned expense ${str(row.title)}`, at),
    ],
  );
}

// The digest may include older backlog, not just last month's plans. Never substitute
// today's destination or the latest plan revision for the occurrence the owner saw.
export async function applyMonthClose(
  ws: Db,
  tz: string,
  action: "roll" | "drop",
  expected: { id: string; revision: number; status: "planned" | "partial"; from: string; to: string },
): Promise<string | null> {
  const { id, revision, status, from, to } = expected;
  if (!isValidYearMonth(from) || from >= to || to !== monthOf(todayInTz(tz))) return null;

  const condition = "id = ? AND revision = ? AND status = ? AND target_month = ?";
  const args = [id, revision, status, from];
  const row = await ws.one(`SELECT * FROM money_planned_expenses WHERE ${condition}`, args);
  if (!row) return null;
  const transition = await planTransition(ws, row, action === "drop" ? "drop" : null, "telegram", tz, {
    sql: `EXISTS (SELECT 1 FROM money_planned_expenses WHERE ${condition})`,
    args,
  });
  if (to !== monthOf(todayInTz(tz))) return null;
  if (action === "drop") {
    await dropPlan(ws, row, "telegram", transition);
  } else {
    const at = now();
    const nextDue = row.due_date ? clampDateForMonth(to, Number(str(row.due_date).slice(8, 10))) : null;
    await changePlan(
      ws,
      id,
      transition.guard,
      {
        sql: "UPDATE money_planned_expenses SET target_month = ?, due_date = ?, revision = revision + 1, updated_at = ? WHERE id = ? RETURNING *",
        args: [to, nextDue, at, id],
      },
      [
        moneyAuditStatement(
          "planned_expense",
          "batch",
          "telegram",
          "rollover",
          `Rolled 1 planned expense(s) to ${to}`,
          at,
        ),
      ],
    );
  }
  return str(row.title);
}

/** Moves unfinished planned expenses from a past month to the target month (e.g. Month-End Rollover). */
export async function rolloverPlannedExpenses(
  ws: Db,
  settings: Settings,
  opts?: { ids?: unknown; to_month?: unknown },
  actor = "web",
): Promise<{ moved: MoneyPlannedExpenseView[]; to_month: string }> {
  const today = todayInTz(settings.user.timezone || "UTC");
  const curMonth = monthOf(today);
  let toMonth = curMonth;
  if (opts?.to_month !== undefined && opts.to_month !== null && opts.to_month !== "") {
    if (typeof opts.to_month !== "string" || !isValidYearMonth(opts.to_month.trim())) {
      throw new HttpError(422, "invalid", "to_month must be YYYY-MM.");
    }
    toMonth = opts.to_month.trim();
  }

  const accounts = await listAccounts(ws, { includeArchived: true });
  const names = new Map(accounts.map((a) => [a.id, a.name]));

  let rows: Row[];
  if (opts?.ids !== undefined) {
    if (!Array.isArray(opts.ids)) throw new HttpError(422, "invalid", "ids must be a list of planned expense IDs.");
    if (opts.ids.length === 0) return { moved: [], to_month: toMonth };
    if (opts.ids.length > 50) throw new HttpError(422, "invalid", "At most 50 planned expenses per rollover.");
    const cleanIds = opts.ids.map((x) => {
      if (typeof x !== "string" || !x.trim())
        throw new HttpError(422, "invalid", "Each id must be a non-empty string.");
      return x.trim();
    });
    const marks = cleanIds.map(() => "?").join(",");
    rows = await ws.all(
      `SELECT * FROM money_planned_expenses WHERE id IN (${marks}) AND status IN ('planned', 'partial')`,
      cleanIds,
    );
  } else {
    rows = await ws.all(
      `SELECT * FROM money_planned_expenses
       WHERE status IN ('planned', 'partial') AND target_month IS NOT NULL AND target_month < ?`,
      [toMonth],
    );
  }

  if (rows.length === 0) return { moved: [], to_month: toMonth };
  const at = now();
  const stmts: Stmt[] = rows.map((r) => {
    const nextDue = r.due_date ? clampDateForMonth(toMonth, Number(str(r.due_date).slice(8, 10))) : null;
    return {
      sql: "UPDATE money_planned_expenses SET target_month = ?, due_date = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
      args: [toMonth, nextDue, at, str(r.id)],
    };
  });
  await ws.tx(stmts);
  const movedIds = rows.map((r) => str(r.id));
  const marks = movedIds.map(() => "?").join(",");
  const afterRows = await ws.all(`SELECT * FROM money_planned_expenses WHERE id IN (${marks})`, movedIds);
  const moved = afterRows.map((r) => plannedView(r, names));
  await logMoneyAudit(
    ws,
    "planned_expense",
    "batch",
    actor,
    "rollover",
    `Rolled ${moved.length} planned expense(s) to ${toMonth}`,
  );
  return { moved, to_month: toMonth };
}

// ---- People IOU Ledger (Lending & Borrowing) ----

export function iouView(r: Row): MoneyIouView {
  return {
    id: str(r.id),
    person: str(r.person),
    direction: str(r.direction) === "i_owe" ? "i_owe" : "owed_to_me",
    principal_minor: num(r.principal_minor),
    remaining_minor: num(r.remaining_minor),
    currency: str(r.currency) || "BDT",
    is_preexisting: num(r.is_preexisting) === 1,
    account_id: r.account_id ? str(r.account_id) : null,
    source_tx_id: r.source_tx_id ? str(r.source_tx_id) : null,
    due_date: r.due_date ? str(r.due_date) : null,
    status: (str(r.status) || "open") as MoneyIouStatus,
    note: str(r.note),
    revision: num(r.revision) || 1,
    created_at: str(r.created_at),
    updated_at: str(r.updated_at),
  };
}

export function buildIousFromRows(rows: Row[]): { ious: MoneyIouView[]; people: MoneyPersonSummary[] } {
  const ious = rows.map(iouView);
  const byPerson = new Map<string, MoneyPersonSummary>();
  for (const item of ious) {
    const key = item.person.toLowerCase();
    const cur = byPerson.get(key) ?? {
      person: item.person,
      owed_to_me_minor: 0,
      i_owe_minor: 0,
      net_minor: 0,
      open_count: 0,
      items: [],
    };
    cur.items.push(item);
    if (item.status === "open" || item.status === "partial") {
      cur.open_count += 1;
      if (item.direction === "owed_to_me") cur.owed_to_me_minor += item.remaining_minor;
      else cur.i_owe_minor += item.remaining_minor;
      cur.net_minor = cur.owed_to_me_minor - cur.i_owe_minor;
    }
    byPerson.set(key, cur);
  }
  const people = [...byPerson.values()].sort(
    (a, b) => Math.abs(b.net_minor) - Math.abs(a.net_minor) || a.person.localeCompare(b.person),
  );
  return { ious, people };
}

export async function listIous(
  ws: Db,
  opts?: { person?: string | undefined; includeSettled?: boolean | undefined },
): Promise<{ ious: MoneyIouView[]; people: MoneyPersonSummary[] }> {
  const where: string[] = [];
  const args: string[] = [];
  if (!opts?.includeSettled) where.push("status IN ('open', 'partial')");
  if (opts?.person?.trim()) {
    where.push("LOWER(person) LIKE LOWER(?)");
    args.push(`%${opts.person.trim()}%`);
  }
  const rows = await ws.all(
    `SELECT * FROM money_ious ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY CASE status WHEN 'open' THEN 1 WHEN 'partial' THEN 2 ELSE 3 END, created_at DESC`,
    args,
  );
  return buildIousFromRows(rows);
}

export async function recordIou(
  ws: Db,
  settings: Settings,
  input: {
    person: unknown;
    direction: unknown;
    amount_minor?: unknown;
    amount?: unknown;
    account?: unknown;
    account_id?: unknown;
    is_preexisting?: unknown;
    due_date?: unknown;
    occurred_on?: unknown;
    note?: unknown;
    op_id?: unknown;
  },
  actor = "web",
): Promise<{ iou: MoneyIouView; transaction_id: string | null }> {
  const person = checkText(input.person, "person", 80, true);
  const direction = String(input.direction ?? "").trim() as MoneyIouDirection;
  if (!(MONEY_IOU_DIRECTIONS as readonly string[]).includes(direction)) {
    throw new HttpError(422, "invalid", "direction must be 'owed_to_me' or 'i_owe'.");
  }
  const amountMinor = parseMinor(input.amount_minor, input.amount, "amount");
  const dueDate = typeof input.due_date === "string" && input.due_date.trim() ? input.due_date.trim() : null;
  if (dueDate && !isValidIsoDate(dueDate)) throw new HttpError(422, "invalid", "due_date must be YYYY-MM-DD.");
  const isPreexisting = input.is_preexisting === true;
  const note = checkText(input.note, "note", 400);
  const currency = (settings.money?.currency || "BDT").toUpperCase();
  const opId = moneyOpId(input.op_id);
  const noCashKey = opId ? cashlessMoneyKey(opId) : null;
  const prefix = "preexisting-iou:";
  // A key is evidence of this operation only if it points back to the completed IOU.
  async function recorded(id: string, tx: string | null) {
    const row = await ws.one("SELECT * FROM money_ious WHERE id = ?", [id]);
    if (!row || row.source_tx_id !== tx || num(row.is_preexisting) !== (isPreexisting ? 1 : 0)) {
      throw unverifiedEffect(tx ?? id);
    }
    return { iou: iouView(row), transaction_id: tx };
  }
  async function replay() {
    if (!opId || !noCashKey) return null;
    const [ledger, cashless] = await ws.many([
      { sql: "SELECT id, iou_id FROM money_transactions WHERE op_id = ?", args: [opId] },
      { sql: "SELECT value FROM money_meta WHERE key = ?", args: [noCashKey] },
    ]);
    const tx = ledger?.[0];
    const claim = cashless?.[0];
    if (claim) {
      const value = str(claim.value);
      if (tx || !isPreexisting || !value.startsWith(prefix)) throw unverifiedEffect(value);
      return recorded(value.slice(prefix.length), null);
    }
    if (!tx) return null;
    if (isPreexisting || !tx.iou_id) throw unverifiedEffect(str(tx.id));
    await requireCompletedLink(ws, str(tx.id), { operation: "iou_origin", target: str(tx.iou_id) });
    return recorded(str(tx.iou_id), str(tx.id));
  }
  const prior = await replay();
  if (prior) return prior;
  const id = await nextMoneyId(ws, "IOU", "money_ious", 3);
  const insert = (at: string, tx: string | null, account: string | null): Stmt => ({
    sql: `INSERT INTO money_ious
       (id, person, direction, principal_minor, remaining_minor, currency, is_preexisting, account_id, source_tx_id, due_date, status, note, revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, 1, ?, ?) RETURNING *`,
    args: [
      id,
      person,
      direction,
      amountMinor,
      amountMinor,
      currency,
      isPreexisting ? 1 : 0,
      account,
      tx,
      dueDate,
      note,
      at,
      at,
    ],
  });
  const audit = (at: string) =>
    moneyAuditStatement(
      "iou",
      id,
      actor,
      "create",
      `${direction === "owed_to_me" ? `${person} owes me` : `I owe ${person}`} ${formatMinor(amountMinor, currency)}${isPreexisting ? " (pre-existing)" : ""}`,
      at,
    );
  if (isPreexisting) {
    const at = now();
    const writes = [insert(at, null, null), audit(at)];
    if (noCashKey)
      writes.push({ sql: "INSERT INTO money_meta (key, value) VALUES (?, ?)", args: [noCashKey, prefix + id] });
    try {
      const [result] = await ws.tx(writes, opId ? unusedMoneyOperation(opId) : undefined);
      if (!result?.[0]) throw new Error("IOU insert did not return its row.");
      return { iou: iouView(result[0]), transaction_id: null };
    } catch (err) {
      if (err instanceof DbError && err.guard) {
        const winner = await replay();
        if (winner) return winner;
      }
      throw err;
    }
  }

  const posted = await logDomainTransaction(
    ws,
    settings,
    {
      kind: direction === "owed_to_me" ? "expense" : "income",
      amount_minor: amountMinor,
      account: String(input.account_id ?? input.account ?? "").trim() || undefined,
      category: direction === "owed_to_me" ? "Lending" : "Borrowing",
      merchant: person,
      note: note || (direction === "owed_to_me" ? `Lent to ${person}` : `Borrowed from ${person}`),
      occurred_on: input.occurred_on,
      op_id: opId,
    },
    {
      operation: "iou_origin",
      target: id,
      guard: { sql: "NOT EXISTS (SELECT 1 FROM money_ious WHERE id = ?)", args: [id] },
      advance: insert,
      audit,
    },
    actor,
  );
  if (posted.deduped) return recorded(str(posted.transaction.iou_id), posted.transaction.id);
  if (!posted.advancedParent) throw new Error("IOU posting did not return its row.");
  return { iou: iouView(posted.advancedParent), transaction_id: posted.transaction.id };
}

function iouClaim(row: Row): Stmt {
  return {
    sql: "EXISTS (SELECT 1 FROM money_ious WHERE id = ? AND revision = ? AND status = ? AND remaining_minor = ?)",
    args: [str(row.id), num(row.revision), str(row.status), num(row.remaining_minor)],
  };
}

function iouChanged(id: string): HttpError {
  return new HttpError(409, "iou_changed", `IOU ${id} changed. Review its remaining balance before trying again.`);
}

export async function settleIou(
  ws: Db,
  settings: Settings,
  idOrPerson: string,
  input?: {
    amount_minor?: unknown;
    amount?: unknown;
    account?: unknown;
    account_id?: unknown;
    occurred_on?: unknown;
    note?: unknown;
    forgive?: unknown;
    op_id?: unknown;
  },
  actor = "web",
): Promise<{ iou: MoneyIouView; transaction_id: string | null }> {
  const ref = idOrPerson.trim();
  const direct = await ws.one("SELECT * FROM money_ious WHERE LOWER(id) = LOWER(?)", [ref]);
  const candidates = direct
    ? [direct]
    : await ws.all(
        "SELECT * FROM money_ious WHERE LOWER(person) = LOWER(?) AND status IN ('open', 'partial') ORDER BY created_at ASC",
        [ref],
      );

  // Check the key after reading candidates but before validating the lookup: a concurrent
  // same-key full repayment may already have removed the last open IOU for this person.
  const opId = input?.forgive === true ? null : moneyOpId(input?.op_id);
  if (opId) {
    const tx = await ws.one("SELECT id, iou_id FROM money_transactions WHERE op_id = ?", [opId]);
    if (tx) {
      const id = str(tx.iou_id);
      await requireCompletedLink(ws, str(tx.id), { operation: "iou_repayment", target: id });
      const iou = await ws.one("SELECT * FROM money_ious WHERE id = ?", [id]);
      if (!iou || ![id, str(iou.person)].some((name) => name.toLowerCase() === ref.toLowerCase())) {
        throw unverifiedEffect(str(tx.id));
      }
      return { iou: iouView(iou), transaction_id: str(tx.id) };
    }
  }
  if (candidates.length > 1) {
    const list = candidates
      .map(
        (r) =>
          `${str(r.id)} (${str(r.direction) === "owed_to_me" ? "owes you" : "you owe"} ${formatMinor(num(r.remaining_minor), str(r.currency) || "BDT")})`,
      )
      .join(", ");
    throw new HttpError(
      409,
      "ambiguous",
      `Multiple open IOUs found for '${idOrPerson}': ${list}. Specify the exact IOU-xxx ID.`,
    );
  }
  const first = candidates[0];
  if (!first) throw new HttpError(404, "not_found", `No open IOU found for '${idOrPerson}'.`);
  let row: Row = first;
  const id = str(row.id);
  if (num(row.remaining_minor) <= 0 || (row.status !== "open" && row.status !== "partial")) {
    throw new HttpError(409, "already_settled", `IOU ${id} is already closed.`);
  }
  const currency = str(row.currency) || "BDT";
  const person = str(row.person);
  const owedToMe = row.direction === "owed_to_me";
  if (input?.forgive === true) {
    const at = now();
    try {
      const [changed] = await ws.tx(
        [
          {
            sql: "UPDATE money_ious SET remaining_minor = 0, status = 'forgiven', revision = revision + 1, updated_at = ? WHERE id = ? RETURNING *",
            args: [at, id],
          },
          moneyAuditStatement(
            "iou",
            id,
            actor,
            "forgive",
            `Forgave remaining ${formatMinor(num(row.remaining_minor), currency)} with ${person}`,
            at,
          ),
        ],
        iouClaim(row),
      );
      if (!changed?.[0]) throw new Error("IOU write-off did not return its row.");
      return { iou: iouView(changed[0]), transaction_id: null };
    } catch (err) {
      if (err instanceof DbError && err.guard) throw iouChanged(id);
      throw err;
    }
  }

  const hasAmount =
    (input?.amount_minor !== undefined && input.amount_minor !== null && input.amount_minor !== "") ||
    (input?.amount !== undefined && input.amount !== null && input.amount !== "");
  const explicit = hasAmount ? parseMinor(input?.amount_minor, input?.amount, "amount") : null;
  const settleMinor = explicit ?? num(row.remaining_minor);
  if (settleMinor > num(row.remaining_minor)) {
    throw new HttpError(
      422,
      "invalid",
      `Settlement (${formatMinor(settleMinor, currency)}) exceeds remaining IOU balance (${formatMinor(num(row.remaining_minor), currency)}).`,
    );
  }
  for (let attempt = 0; ; attempt++) {
    const remaining = num(row.remaining_minor);
    const nextRemaining = remaining - settleMinor;
    const nextStatus: MoneyIouStatus = nextRemaining === 0 ? "settled" : "partial";
    try {
      const posted = await logDomainTransaction(
        ws,
        settings,
        {
          kind: owedToMe ? "refund" : "expense",
          amount_minor: settleMinor,
          account: String(input?.account_id ?? input?.account ?? "").trim() || undefined,
          category: owedToMe ? "Lending" : "Debt Repayment",
          merchant: person,
          note: checkText(input?.note, "note", 300) || (owedToMe ? `Repayment from ${person}` : `Repaid ${person}`),
          occurred_on: input?.occurred_on,
          op_id: opId,
        },
        {
          operation: "iou_repayment",
          target: id,
          guard: iouClaim(row),
          advance: (at) => ({
            sql: "UPDATE money_ious SET remaining_minor = ?, status = ?, revision = revision + 1, updated_at = ? WHERE id = ? RETURNING *",
            args: [nextRemaining, nextStatus, at, id],
          }),
          audit: (at) =>
            moneyAuditStatement(
              "iou",
              id,
              actor,
              nextStatus === "settled" ? "settle" : "partial_settle",
              `Settled ${formatMinor(settleMinor, currency)} with ${person} (${formatMinor(nextRemaining, currency)} left)`,
              at,
            ),
        },
        actor,
      );
      const current = posted.advancedParent ?? (await ws.one("SELECT * FROM money_ious WHERE id = ?", [id]));
      if (!current) throw unverifiedEffect(posted.transaction.id);
      return { iou: iouView(current), transaction_id: posted.transaction.id };
    } catch (err) {
      if (!(err instanceof DbError && err.guard)) throw err;
      // Rebase an explicit affordable installment once, only after competing repayment progress.
      // Never reinterpret a stale full/default amount, write-off, Undo or change of terms.
      if (attempt || explicit === null || settleMinor === remaining) throw iouChanged(id);
      const fresh = await ws.one("SELECT * FROM money_ious WHERE id = ?", [id]);
      if (
        fresh?.status !== "partial" ||
        num(fresh.revision) !== num(row.revision) + 1 ||
        num(fresh.remaining_minor) >= remaining ||
        num(fresh.remaining_minor) < settleMinor ||
        [
          "person",
          "direction",
          "principal_minor",
          "currency",
          "is_preexisting",
          "account_id",
          "source_tx_id",
          "due_date",
          "note",
        ].some((k) => fresh[k] !== row[k])
      ) {
        throw iouChanged(id);
      }
      row = fresh;
    }
  }
}

// ---- Cumulative Savings Goals (e.g., 100k) & Monthly Savings Targets ----

export async function getMonthlySavingsTarget(
  ws: Db,
  settings: Settings,
  month: string,
): Promise<{ target_minor: number; is_override: boolean; closed_at: string | null }> {
  const row = await ws.one("SELECT * FROM money_monthly_targets WHERE month = ?", [month]);
  if (row) {
    checkTargetUnits([row], settings);
    return {
      target_minor: num(row.savings_target_minor),
      is_override: true,
      closed_at: row.closed_at ? str(row.closed_at) : null,
    };
  }
  return {
    target_minor: settings.money?.default_monthly_savings_minor ?? 0,
    is_override: false,
    closed_at: null,
  };
}

export async function setMonthlySavingsTarget(
  ws: Db,
  settings: Settings,
  input: { month?: unknown; target_minor?: unknown; target?: unknown; notes?: unknown },
  actor = "web",
): Promise<{ month: string; target_minor: number }> {
  const today = todayInTz(settings.user.timezone || "UTC");
  const month = typeof input.month === "string" && input.month.trim() ? input.month.trim() : monthOf(today);
  if (!isValidYearMonth(month)) throw new HttpError(422, "invalid", "month must be YYYY-MM.");
  const targetMinor = parseMinor(input.target_minor, input.target, "target", { allowZero: true });
  const notes = checkText(input.notes, "notes", 300);
  await ws.run(
    `INSERT INTO money_monthly_targets (month, savings_target_minor, notes, updated_at, currency)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(month) DO UPDATE SET savings_target_minor = excluded.savings_target_minor, notes = excluded.notes, updated_at = excluded.updated_at`,
    [month, targetMinor, notes, now(), settings.money.currency],
  );
  await logMoneyAudit(
    ws,
    "monthly_target",
    month,
    actor,
    "set",
    `Set ${month} savings target to ${formatMinor(targetMinor, settings.money?.currency || "BDT")}`,
  );
  return { month, target_minor: targetMinor };
}

export function buildGoalsFromRows(
  goalRows: Row[],
  contribRows: Row[],
  accountNames: Map<string, string>,
  curMonth: string,
  plannedPace: number,
): MoneySavingsGoalView[] {
  const byGoal = new Map<string, { total: number; months: Set<string> }>();
  for (const r of contribRows) {
    const gid = str(r.goal_id);
    const cur = byGoal.get(gid) ?? { total: 0, months: new Set<string>() };
    cur.total += num(r.total);
    // Count EVERY month with savings activity (including withdrawals) so avg monthly pace is never overstated!
    cur.months.add(str(r.month));
    byGoal.set(gid, cur);
  }

  return goalRows.map((r) => {
    const id = str(r.id);
    const target = num(r.target_minor);
    const opening = num(r.opening_saved_minor);
    const stats = byGoal.get(id);
    const contributed = stats?.total ?? 0;
    const saved = Math.max(0, opening + contributed);
    const remaining = Math.max(0, target - saved);
    const pct = target > 0 ? Math.min(100, Math.round((saved / target) * 100)) : 100;
    const activeMonths = stats?.months.size ?? 0;
    const avgMonthly = activeMonths > 0 && contributed > 0 ? Math.round(contributed / activeMonths) : 0;

    const plannedEtaMonths = remaining === 0 ? 0 : plannedPace > 0 ? Math.ceil(remaining / plannedPace) : null;
    const actualEtaMonths = remaining === 0 ? 0 : avgMonthly > 0 ? Math.ceil(remaining / avgMonthly) : null;
    const linkedId = r.linked_account_id ? str(r.linked_account_id) : null;

    return {
      id,
      name: str(r.name),
      target_minor: target,
      opening_saved_minor: opening,
      contributed_minor: contributed,
      saved_minor: saved,
      remaining_minor: remaining,
      pct,
      currency: str(r.currency) || "BDT",
      linked_account_id: linkedId,
      linked_account_name: linkedId ? (accountNames.get(linkedId) ?? linkedId) : "",
      status: (str(r.status) || "active") as "active" | "completed" | "archived",
      notes: str(r.notes),
      avg_monthly_saved_minor: avgMonthly,
      planned_eta_months: plannedEtaMonths,
      planned_eta_month: plannedEtaMonths !== null ? addMonths(curMonth, plannedEtaMonths) : null,
      actual_eta_months: actualEtaMonths,
      actual_eta_month: actualEtaMonths !== null ? addMonths(curMonth, actualEtaMonths) : null,
      revision: num(r.revision) || 1,
      created_at: str(r.created_at),
      updated_at: str(r.updated_at),
    };
  });
}

export async function listSavingsGoals(
  ws: Db,
  settings: Settings,
  opts?: { month?: string | undefined; includeArchived?: boolean | undefined },
): Promise<MoneySavingsGoalView[]> {
  const today = todayInTz(settings.user.timezone || "UTC");
  const curMonth = opts?.month && isValidYearMonth(opts.month) ? opts.month : monthOf(today);
  const [accRows = [], targetRows = [], goalRows = [], contribRows = []] = await ws.many([
    { sql: "SELECT id, name FROM money_accounts" },
    { sql: "SELECT savings_target_minor, currency FROM money_monthly_targets WHERE month = ?", args: [curMonth] },
    {
      sql: `SELECT * FROM money_savings_goals ${opts?.includeArchived ? "" : "WHERE status != 'archived'"}
            ORDER BY CASE status WHEN 'active' THEN 1 WHEN 'completed' THEN 2 ELSE 3 END, created_at ASC`,
    },
    {
      sql: `SELECT goal_id, month, SUM(amount_minor) AS total
            FROM money_savings_contributions
            WHERE deleted_at IS NULL
            GROUP BY goal_id, month`,
    },
  ]);
  const names = new Map(accRows.map((a) => [str(a.id), str(a.name)]));
  checkTargetUnits(targetRows, settings);
  const currentMonthlyTarget = targetRows[0]
    ? num(targetRows[0].savings_target_minor)
    : (settings.money?.default_monthly_savings_minor ?? 0);
  return buildGoalsFromRows(goalRows, contribRows, names, curMonth, currentMonthlyTarget);
}

export async function saveSavingsGoal(
  ws: Db,
  settings: Settings,
  input: {
    id?: unknown;
    name?: unknown;
    target_minor?: unknown;
    target?: unknown;
    opening_saved_minor?: unknown;
    opening_saved?: unknown;
    linked_account?: unknown;
    linked_account_id?: unknown;
    status?: unknown;
    notes?: unknown;
  },
  actor = "web",
): Promise<MoneySavingsGoalView> {
  const idStr = typeof input.id === "string" ? input.id.trim() : "";
  const accounts = await listAccounts(ws, { includeArchived: true });
  const existing = idStr ? await ws.one("SELECT * FROM money_savings_goals WHERE id = ?", [idStr]) : undefined;
  if (idStr && !existing) throw new HttpError(404, "not_found", `Savings goal ${idStr} was not found.`);

  const name = input.name !== undefined ? checkText(input.name, "name", 100, true) : existing ? str(existing.name) : "";
  if (!name) throw new HttpError(422, "invalid", "name is required.");

  const hasTarget =
    (input.target_minor !== undefined && input.target_minor !== null && input.target_minor !== "") ||
    (input.target !== undefined && input.target !== null && input.target !== "");
  const targetMinor = hasTarget
    ? parseMinor(input.target_minor, input.target, "target")
    : existing
      ? num(existing.target_minor)
      : (() => {
          throw new HttpError(422, "invalid", "target is required.");
        })();

  const hasOpening =
    (input.opening_saved_minor !== undefined &&
      input.opening_saved_minor !== null &&
      input.opening_saved_minor !== "") ||
    (input.opening_saved !== undefined && input.opening_saved !== null && input.opening_saved !== "");
  const openingMinor = hasOpening
    ? parseMinor(input.opening_saved_minor, input.opening_saved, "opening_saved", { allowZero: true })
    : existing
      ? num(existing.opening_saved_minor)
      : 0;

  let linkedId: string | null = existing?.linked_account_id ? str(existing.linked_account_id) : null;
  if (input.linked_account_id !== undefined || input.linked_account !== undefined) {
    const linkedRef = String(input.linked_account_id ?? input.linked_account ?? "").trim();
    if (!linkedRef) {
      linkedId = null;
    } else {
      const linkedAcc = resolveAccountFromList(accounts, linkedRef);
      if (!linkedAcc) throw new HttpError(422, "invalid", `Linked account '${linkedRef}' was not found.`);
      if (!SAVINGS_ACCOUNT_TYPES.has(linkedAcc.type)) {
        throw new HttpError(422, "invalid", "linked_account must be a savings or dps_fdr account.");
      }
      linkedId = linkedAcc.id;
    }
  }

  const notes = input.notes !== undefined ? checkText(input.notes, "notes", 400) : existing ? str(existing.notes) : "";
  const at = now();

  if (idStr && existing) {
    const status =
      typeof input.status === "string" && ["active", "completed", "archived"].includes(input.status)
        ? input.status
        : str(existing.status);
    await ws.run(
      `UPDATE money_savings_goals
       SET name = ?, target_minor = ?, opening_saved_minor = ?, linked_account_id = ?, status = ?, notes = ?,
           revision = revision + 1, updated_at = ?
       WHERE id = ?`,
      [name, targetMinor, openingMinor, linkedId, status, notes, at, idStr],
    );
    await logMoneyAudit(ws, "savings_goal", idStr, actor, "update", `Updated goal ${name}`);
    const all = await listSavingsGoals(ws, settings, { includeArchived: true });
    return all.find((g) => g.id === idStr) as MoneySavingsGoalView;
  }

  const id = await nextMoneyId(ws, "SG", "money_savings_goals", 3);
  await ws.run(
    `INSERT INTO money_savings_goals
       (id, name, target_minor, opening_saved_minor, currency, linked_account_id, status, notes, revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, 1, ?, ?)`,
    [id, name, targetMinor, openingMinor, (settings.money?.currency || "BDT").toUpperCase(), linkedId, notes, at, at],
  );
  await logMoneyAudit(
    ws,
    "savings_goal",
    id,
    actor,
    "create",
    `Created savings goal ${name} (target ${formatMinor(targetMinor, settings.money?.currency || "BDT")})`,
  );
  const all = await listSavingsGoals(ws, settings, { includeArchived: true });
  return all.find((g) => g.id === id) as MoneySavingsGoalView;
}

// Existing covered plans and pre-existing IOUs share this workspace-wide operation-key registry.
// Never infer an earlier earmark from its amount, note or other similar-looking history.
const EARMARK_RECEIPT = "earmark:";

async function priorEarmark(ws: Db, opId: string | null) {
  if (!opId) return null;
  const [cashless, ledger] = await ws.many([
    { sql: "SELECT value FROM money_meta WHERE key = ?", args: [cashlessMoneyKey(opId)] },
    { sql: "SELECT id FROM money_transactions WHERE op_id = ?", args: [opId] },
  ]);
  if (ledger?.[0]) throw unverifiedEffect(str(ledger[0].id));
  if (!cashless?.[0]) return null;
  const value = str(cashless[0].value);
  if (!value.startsWith(EARMARK_RECEIPT)) throw unverifiedEffect(value);
  const id = value.slice(EARMARK_RECEIPT.length);
  const row = await ws.one(
    "SELECT goal_id FROM money_savings_contributions WHERE id = ? AND kind = 'earmark' AND tx_id IS NULL AND deleted_at IS NULL",
    [id],
  );
  if (!row) throw unverifiedEffect(id);
  return { id, goalId: str(row.goal_id) };
}

async function postEarmark(
  ws: Db,
  goal: MoneySavingsGoalView,
  account: MoneyAccountView | null,
  amount: number,
  month: string,
  note: string,
  opId: string | null,
  actor: string,
): Promise<string> {
  const target: Stmt = {
    sql: "EXISTS (SELECT 1 FROM money_savings_goals WHERE id = ? AND status != 'archived')",
    args: [goal.id],
  };
  const liquidTypes = [...LIQUID_ACCOUNT_TYPES];
  const location: Stmt = account
    ? {
        sql: `EXISTS (SELECT 1 FROM money_accounts WHERE id = ? AND archived = 0 AND type IN (${liquidTypes.map(() => "?").join(",")}))`,
        args: [account.id, ...liquidTypes],
      }
    : { sql: "1" };
  // Only live earmarks count toward either floor. IS compares the selected bucket including NULL
  // (the general pool); opening balances, transfers and other goals cannot fund a withdrawal.
  const room: Stmt = {
    sql: `SELECT MIN(COALESCE(SUM(amount_minor), 0),
                     COALESCE(SUM(CASE WHEN account_id IS ? THEN amount_minor ELSE 0 END), 0)) AS available
          FROM money_savings_contributions WHERE goal_id = ? AND kind = 'earmark' AND deleted_at IS NULL`,
    args: [account?.id ?? null, goal.id],
  };
  const guards = [target, location];
  if (amount < 0) guards.push({ sql: `(${room.sql}) >= ?`, args: [...(room.args ?? []), -amount] });
  if (opId) guards.push(unusedMoneyOperation(opId));

  const id = await nextMoneyId(ws, "SC", "money_savings_contributions", 4);
  const at = now();
  const writes: Stmt[] = [
    {
      sql: `INSERT INTO money_savings_contributions (id, goal_id, month, amount_minor, kind, tx_id, account_id, note, created_at)
            VALUES (?, ?, ?, ?, 'earmark', NULL, ?, ?, ?)`,
      args: [id, goal.id, month, amount, account?.id ?? null, note || `Earmarked for ${goal.name}`, at],
    },
    moneyAuditStatement(
      "savings_goal",
      goal.id,
      actor,
      "earmark",
      `Earmarked ${formatMinor(amount, goal.currency)} toward ${goal.name}${account ? ` (${account.name})` : ""}`,
      at,
    ),
  ];
  if (opId)
    writes.push({
      sql: "INSERT INTO money_meta (key, value) VALUES (?, ?)",
      args: [cashlessMoneyKey(opId), EARMARK_RECEIPT + id],
    });
  try {
    // BEGIN IMMEDIATE serializes the eligibility, both balances and key claim with the row and audit.
    await ws.tx(writes, {
      sql: guards.map((g) => `(${g.sql})`).join(" AND "),
      args: guards.flatMap((g) => g.args ?? []),
    });
    return id;
  } catch (err) {
    if (!(err instanceof DbError && err.guard)) throw err;
    const winner = await priorEarmark(ws, opId);
    if (winner) {
      if (winner.goalId !== goal.id) throw unverifiedEffect(winner.id);
      return winner.id;
    }
    // Diagnose a rejected claim without using this later read to authorize any write.
    const state = await ws.one(
      `SELECT ${target.sql} AS goal_ok, ${location.sql} AS location_ok${amount < 0 ? `, (${room.sql}) AS available` : ""}`,
      [...(target.args ?? []), ...(location.args ?? []), ...(amount < 0 ? (room.args ?? []) : [])],
    );
    if (state && (!num(state.goal_ok) || !num(state.location_ok))) {
      throw new HttpError(
        409,
        "earmark_changed",
        "The savings goal or its account is no longer available for earmarks.",
      );
    }
    if (state && amount < 0 && -amount > num(state.available)) {
      throw new HttpError(
        422,
        "insufficient_earmark",
        `Cannot withdraw ${formatMinor(-amount, goal.currency)}: only ${formatMinor(Math.max(0, num(state.available)), goal.currency)} is earmarked for '${goal.name}'${account ? ` in ${account.name}` : " in the general pool"}.`,
      );
    }
    throw err;
  }
}

/**
 * Contributes toward a savings goal either by:
 *   - kind = 'transfer': moves money from a liquid account -> savings/DPS account, OR
 *   - kind = 'earmark': virtually sets money aside inside an active liquid account (with floor checks on withdrawals).
 */
export async function contributeToSavingsGoal(
  ws: Db,
  settings: Settings,
  goalRef: string,
  input: {
    amount_minor?: unknown;
    amount?: unknown;
    kind?: unknown;
    from_account?: unknown;
    to_account?: unknown;
    account?: unknown;
    month?: unknown;
    note?: unknown;
    op_id?: unknown;
  },
  actor = "web",
): Promise<{ goal: MoneySavingsGoalView; contribution_id: string; transaction_id: string | null }> {
  const q = goalRef.trim().toLowerCase();
  if (!q) throw new HttpError(422, "invalid", "Specify a savings goal ID or name.");
  const kind = input.kind === "transfer" ? "transfer" : "earmark";
  const opId = kind === "earmark" ? moneyOpId(input.op_id) : null;
  const prior = await priorEarmark(ws, opId);
  const goals = await listSavingsGoals(ws, settings, { includeArchived: true });
  // A retry is a read, even after exact depletion, an archived account or a now-inactive goal.
  // Fresh name lookups still select only active goals; completed goals are writable by ID as before.
  const named = goals.filter((g) => g.status === "active" || g.id === prior?.goalId);
  let goal = goals.find((g) => g.id.toLowerCase() === q) ?? named.find((g) => g.name.toLowerCase() === q);
  if (!goal) {
    const partial = named.filter((g) => g.name.toLowerCase().includes(q));
    if (partial.length > 1) {
      throw new HttpError(
        409,
        "ambiguous",
        `Multiple savings goals match '${goalRef}': ${partial.map((g) => `${g.id} (${g.name})`).join(", ")}. Specify the exact goal ID or full name.`,
      );
    }
    goal = partial[0];
  }
  if (!goal) throw new HttpError(404, "not_found", `Savings goal '${goalRef}' was not found.`);
  if (prior) {
    if (prior.goalId !== goal.id) throw unverifiedEffect(prior.id);
    return { goal, contribution_id: prior.id, transaction_id: null };
  }
  if (goal.status === "archived") throw new HttpError(409, "archived", `Savings goal '${goal.name}' is archived.`);

  const amountMinor = parseMinor(input.amount_minor, input.amount, "amount", { allowNegative: true });
  const today = todayInTz(settings.user.timezone || "UTC");
  const month = typeof input.month === "string" && input.month.trim() ? input.month.trim() : monthOf(today);
  if (!isValidYearMonth(month)) throw new HttpError(422, "invalid", "month must be YYYY-MM.");
  const note = checkText(input.note, "note", 300);
  const accounts = await listAccounts(ws);

  if (kind === "transfer") {
    if (amountMinor <= 0) throw new HttpError(422, "invalid", "Transfer contribution amount must be positive.");
    const fromRef = String(input.from_account ?? input.account ?? "").trim();
    const toRef = String(input.to_account ?? goal.linked_account_id ?? "").trim();
    if (!fromRef || !toRef) {
      throw new HttpError(
        422,
        "invalid",
        "Transfer savings contribution needs from_account and to_account (or a linked savings account).",
      );
    }
    const fromAcc = resolveAccountFromList(accounts, fromRef);
    const toAcc = resolveAccountFromList(accounts, toRef);
    if (!fromAcc) throw new HttpError(422, "invalid", `Source account '${fromRef}' was not found.`);
    if (!toAcc) throw new HttpError(422, "invalid", `Destination account '${toRef}' was not found.`);
    if (!SAVINGS_ACCOUNT_TYPES.has(toAcc.type)) {
      throw new HttpError(
        422,
        "invalid",
        `'${toAcc.name}' is a ${toAcc.type} account, not a savings/DPS account. Use kind='earmark' to save inside a liquid account.`,
      );
    }
    if (!LIQUID_ACCOUNT_TYPES.has(fromAcc.type)) {
      throw new HttpError(
        422,
        "invalid",
        `Savings transfers must come from a liquid account (bank, mfs, cash), not '${fromAcc.name}' (${fromAcc.type}).`,
      );
    }

    const txRes = await logDomainTransaction(
      ws,
      settings,
      {
        kind: "transfer",
        amount_minor: amountMinor,
        account_id: fromAcc.id,
        to_account_id: toAcc.id,
        category: "Savings",
        merchant: goal.name,
        note: note || `Saved toward ${goal.name}`,
        budget_month: month,
        op_id: input.op_id,
      },
      { operation: "savings_transfer", target: goal.id },
      actor,
    );
    const scRow = await ws.one(
      `SELECT c.id FROM money_domain_receipts r JOIN money_savings_contributions c
       ON c.id = r.detail_id AND c.tx_id = r.tx_id AND c.goal_id = r.target_id
       WHERE r.operation = 'savings_transfer' AND r.tx_id = ? AND r.target_id = ? AND c.deleted_at IS NULL`,
      [txRes.transaction.id, goal.id],
    );
    if (!scRow) throw unverifiedEffect(txRes.transaction.id);
    const refreshed =
      (await listSavingsGoals(ws, settings, { includeArchived: true })).find((g) => g.id === goal.id) ?? goal;
    return { goal: refreshed, contribution_id: str(scRow.id), transaction_id: txRes.transaction.id };
  }

  // Virtual earmark inside an active liquid account (or general pool if account omitted)
  const accRef = String(input.account ?? input.from_account ?? "").trim();
  const acc = accRef ? resolveAccountFromList(accounts, accRef) : null;
  if (accRef && !acc) throw new HttpError(422, "invalid", `Active account '${accRef}' was not found.`);
  if (acc && !LIQUID_ACCOUNT_TYPES.has(acc.type)) {
    throw new HttpError(
      422,
      "invalid",
      `Earmarks must be held in a liquid account (bank, mfs, cash), not '${acc.name}' (${acc.type}).`,
    );
  }

  const scId = await postEarmark(ws, goal, acc, amountMinor, month, note, opId, actor);
  const refreshed =
    (await listSavingsGoals(ws, settings, { includeArchived: true })).find((g) => g.id === goal.id) ?? goal;
  return { goal: refreshed, contribution_id: scId, transaction_id: null };
}

// ---- Category Budgets ----

export async function setBudget(
  ws: Db,
  settings: Settings,
  input: { category: unknown; limit_minor?: unknown; limit?: unknown; month?: unknown },
  actor = "web",
): Promise<{ id: string; category: string; month: string; limit_minor: number }> {
  const category = checkText(input.category, "category", 60, true);
  const month = typeof input.month === "string" && input.month.trim() ? input.month.trim() : "*";
  if (month !== "*" && !isValidYearMonth(month)) {
    throw new HttpError(422, "invalid", "month must be YYYY-MM or '*' for default monthly budget.");
  }
  const limitMinor = parseMinor(input.limit_minor, input.limit, "limit", { allowZero: true });
  const at = now();
  if (limitMinor === 0) {
    await ws.run("DELETE FROM money_budgets WHERE LOWER(category) = LOWER(?) AND month = ?", [category, month]);
    await logMoneyAudit(
      ws,
      "budget",
      `${category}:${month}`,
      actor,
      "delete",
      `Removed budget for ${category} (${month})`,
    );
    return { id: "", category, month, limit_minor: 0 };
  }
  const existing = await ws.one("SELECT id FROM money_budgets WHERE LOWER(category) = LOWER(?) AND month = ?", [
    category,
    month,
  ]);
  const id = existing ? str(existing.id) : await nextMoneyId(ws, "BG", "money_budgets", 3);
  if (existing) {
    await ws.run("UPDATE money_budgets SET limit_minor = ?, updated_at = ? WHERE id = ?", [limitMinor, at, id]);
  } else {
    await ws.run(
      "INSERT INTO money_budgets (id, category, month, limit_minor, currency, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      [id, category, month, limitMinor, (settings.money?.currency || "BDT").toUpperCase(), at],
    );
  }
  await logMoneyAudit(
    ws,
    "budget",
    id,
    actor,
    "set",
    `Set ${category} budget (${month}) to ${formatMinor(limitMinor, settings.money?.currency || "BDT")}`,
  );
  return { id, category, month, limit_minor: limitMinor };
}
