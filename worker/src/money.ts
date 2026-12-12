// Core personal money ledger: accounts (money locations), categories, transactions (expenses, income sources,
// transfers + fees, withdrawals/deposits, refunds, split bills, reconciliation adjustments), search, undo, and CSV export.
// Stored outside jobs/snapshot.py ENGINE_TABLES so GitHub Actions work syncs never touch money rows.

import {
  MONEY_ACCOUNT_TYPES,
  MONEY_TX_KINDS,
  type MoneyAccountType,
  type MoneyAccountView,
  type MoneyCategoryView,
  type MoneyLocationBreakdown,
  type MoneyTransactionView,
  type MoneyTxKind,
  type Settings,
} from "../../shared/types.ts";
import { type Db, DbError, num, type Row, type Stmt, str } from "./db.ts";
import { HttpError } from "./http.ts";
import { postingKey, projectTransaction } from "./money_input.ts";
import {
  assignSplitShares,
  isLedgerReplay,
  type ParentOperation,
  receipt,
  requireCompletedLink,
  transactionEffects,
  unverifiedEffect,
} from "./money_receipts.ts";
import { addCalendarDays, localParts } from "./reminders.ts";
import { now } from "./users.ts";

export const LIQUID_ACCOUNT_TYPES = new Set<MoneyAccountType>(["bank", "mfs", "cash"]);
export const SAVINGS_ACCOUNT_TYPES = new Set<MoneyAccountType>(["savings", "dps_fdr"]);

export const DEFAULT_EXPENSE_CATEGORIES: { name: string; color: string }[] = [
  { name: "Food & Dining", color: "orange" },
  { name: "Groceries", color: "lime" },
  { name: "Transport", color: "cyan" },
  { name: "Rent & Housing", color: "indigo" },
  { name: "Utilities & Bills", color: "blue" },
  { name: "Family & Home", color: "grape" },
  { name: "Health & Medicine", color: "red" },
  { name: "Shopping", color: "pink" },
  { name: "Entertainment & Subs", color: "violet" },
  { name: "Personal Care", color: "teal" },
  { name: "Education", color: "yellow" },
  { name: "Gifts & Charity", color: "pink" },
  { name: "Fees & Charges", color: "gray" },
  { name: "Other", color: "gray" },
];

export const DEFAULT_INCOME_SOURCES: { name: string; color: string }[] = [
  { name: "Salary", color: "teal" },
  { name: "Freelance", color: "green" },
  { name: "Bonus", color: "cyan" },
  { name: "Family & Gift", color: "grape" },
  { name: "Reimbursement", color: "blue" },
  { name: "Interest & Profit", color: "lime" },
  { name: "Cashback & Refund", color: "indigo" },
  { name: "Other", color: "gray" },
];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const YEAR_MONTH = /^\d{4}-\d{2}$/;

export function isValidIsoDate(s: string): boolean {
  if (!ISO_DATE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === (m ?? 1) - 1 && dt.getUTCDate() === d;
}

export function isValidYearMonth(s: string): boolean {
  if (!YEAR_MONTH.test(s)) return false;
  const [, m] = s.split("-").map(Number);
  return (m ?? 0) >= 1 && (m ?? 0) <= 12;
}

export function daysInMonth(ym: string): number {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y ?? 2026, m ?? 1, 0)).getUTCDate();
}

export function addMonths(ym: string, delta: number): string {
  const [y, m] = ym.split("-").map(Number);
  const total = (y ?? 2026) * 12 + ((m ?? 1) - 1) + delta;
  const ny = Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12;
  return `${ny}-${String(nm + 1).padStart(2, "0")}`;
}

export function clampDateForMonth(ym: string, day: number): string {
  const maxDay = daysInMonth(ym);
  const d = Math.max(1, Math.min(day, maxDay));
  return `${ym}-${String(d).padStart(2, "0")}`;
}

export function todayInTz(tz: string, atMs = Date.now()): string {
  return localParts(atMs, tz).day;
}

export function monthOf(day: string): string {
  return day.slice(0, 7);
}

export function diffDays(fromDay: string, toDay: string): number {
  const a = Date.parse(`${fromDay}T00:00:00Z`);
  const b = Date.parse(`${toDay}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

export function parseMinor(
  minorInput: unknown,
  majorInput: unknown,
  field: string,
  opts?: { allowZero?: boolean; allowNegative?: boolean },
): number {
  let minor: number | null = null;
  if (minorInput !== undefined && minorInput !== null && minorInput !== "") {
    if (typeof minorInput !== "number" || !Number.isInteger(minorInput)) {
      throw new HttpError(422, "invalid", `${field}_minor must be an integer.`);
    }
    minor = minorInput;
  } else if (majorInput !== undefined && majorInput !== null) {
    let amount: string;
    if (typeof majorInput === "string") {
      const cleaned = majorInput.trim();
      if (!cleaned) throw new HttpError(422, "invalid", `${field} is required.`);
      // Only ungrouped decimals or complete Western (125,000) / South Asian (1,25,000) groups.
      const decimal = /^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d*)?|\.\d+)$/;
      if (!decimal.test(cleaned)) throw new HttpError(422, "invalid", `${field} must be a valid number.`);
      amount = cleaned.replace(/,/g, "");
      if (!Number.isFinite(Number(amount))) throw new HttpError(422, "invalid", `${field} must be a valid number.`);
    } else if (typeof majorInput === "number" && Number.isFinite(majorInput)) {
      amount = String(majorInput);
    } else {
      throw new HttpError(422, "invalid", `${field} must be a valid number.`);
    }

    // Only JS numbers can render with an exponent: too small for a cent or far above the limit.
    const negative = amount.startsWith("-");
    if (amount.includes("e")) {
      minor = Math.trunc(Number(amount));
    } else {
      const [whole, fraction = ""] = amount.split(".");
      const cents = Number(`${whole}${fraction.slice(0, 2).padEnd(2, "0")}`);
      // Compare discarded digits exactly. Like Math.round, half cents tie toward positive infinity.
      const third = fraction[2] ?? "0";
      const increment = third > "5" || (third === "5" && (!negative || /[1-9]/.test(fraction.slice(3))));
      minor = increment ? cents + (negative ? -1 : 1) : cents;
    }
  }
  if (minor === null) throw new HttpError(422, "invalid", `${field} is required.`);
  if (!opts?.allowNegative && minor < 0) throw new HttpError(422, "invalid", `${field} cannot be negative.`);
  if (!opts?.allowZero && minor === 0) throw new HttpError(422, "invalid", `${field} must be greater than zero.`);
  if (Math.abs(minor) > 100_000_000_000) throw new HttpError(422, "invalid", `${field} is too large.`);
  return minor;
}

export function formatMinor(minor: number, currency = "BDT"): string {
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  const formattedWhole = whole.toLocaleString("en-US");
  const numStr = frac === 0 ? formattedWhole : `${formattedWhole}.${String(frac).padStart(2, "0")}`;
  return `${sign}${numStr} ${currency}`;
}

export function checkText(v: unknown, field: string, max: number, required = false): string {
  if (v === undefined || v === null) {
    if (required) throw new HttpError(422, "invalid", `${field} is required.`);
    return "";
  }
  if (typeof v !== "string") throw new HttpError(422, "invalid", `${field} must be text.`);
  const cleaned = v.replace(/\s+/g, " ").trim();
  if (required && !cleaned) throw new HttpError(422, "invalid", `${field} cannot be empty.`);
  if (cleaned.length > max) throw new HttpError(422, "invalid", `${field} is longer than ${max} characters.`);
  return cleaned;
}

export function normalizeTags(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  const raw = Array.isArray(v)
    ? v
    : typeof v === "string"
      ? v
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : null;
  if (!raw) throw new HttpError(422, "invalid", "tags must be a list of strings.");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") throw new HttpError(422, "invalid", "Each tag must be text.");
    const clean = item.trim().replace(/^#+/, "").toLowerCase();
    if (!clean) continue;
    const tag = `#${clean.slice(0, 32)}`;
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
    if (out.length >= 12) break;
  }
  return out;
}

export function parseJsonStrings(raw: unknown): string[] {
  try {
    const arr = JSON.parse(typeof raw === "string" ? raw : "[]");
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string" && Boolean(x.trim())) : [];
  } catch {
    return [];
  }
}

/** Allocates `count` monotonic prefixed IDs atomically inside one BEGIN IMMEDIATE transaction. */
export async function allocMoneyIds(ws: Db, prefix: string, table: string, count: number, pad = 3): Promise<string[]> {
  const n = Math.max(1, Math.trunc(count));
  const key = `seq:${prefix}`;
  const start = prefix.length + 2;
  const rows = await ws.tx([
    {
      sql: `INSERT INTO money_meta (key, value)
            SELECT ?, CAST(COALESCE(MAX(CAST(substr(id, ${start}) AS INTEGER)), 0) + 1 AS TEXT)
            FROM ${table} WHERE id LIKE ?
            ON CONFLICT(key) DO NOTHING`,
      args: [key, `${prefix}-%`],
    },
    {
      sql: `UPDATE money_meta
            SET value = CAST(CAST(value AS INTEGER) + ? AS TEXT)
            WHERE key = ?
            RETURNING CAST(value AS INTEGER) - ? AS first_seq`,
      args: [n, key, n],
    },
  ]);
  const first = Math.max(1, num(rows[1]?.[0]?.first_seq) || 1);
  return Array.from({ length: n }, (_, i) => `${prefix}-${String(first + i).padStart(pad, "0")}`);
}

export async function nextMoneyId(ws: Db, prefix: string, table: string, pad = 3): Promise<string> {
  const [id] = await allocMoneyIds(ws, prefix, table, 1, pad);
  return id as string;
}

/** Collision-free group ID for split bills (`SPL-...`) and EMI series (`EMI-...`). */
export function newGroupId(prefix: "SPL" | "EMI"): string {
  return `${prefix}-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

export function moneyAuditStatement(
  entityType: string,
  entityId: string,
  actor: string,
  action: string,
  summary: string,
  at = now(),
  onlyAfterInsert = false,
): Stmt {
  const values = onlyAfterInsert ? "SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1" : "VALUES (?, ?, ?, ?, ?, ?)";
  return {
    sql: `INSERT INTO money_audit_log (entity_type, entity_id, actor, action, summary, created_at) ${values}`,
    args: [entityType, entityId, actor, action, summary.slice(0, 300), at],
  };
}

export async function logMoneyAudit(
  ws: Db,
  entityType: string,
  entityId: string,
  actor: string,
  action: string,
  summary: string,
): Promise<void> {
  const entry = moneyAuditStatement(entityType, entityId, actor, action, summary);
  await ws.run(entry.sql, entry.args).catch(() => undefined);
}

/** Archived or customized defaults still occupy their original slot. */
export async function ensureDefaultCategories(ws: Db, preloaded?: Row[]): Promise<MoneyCategoryView[]> {
  const select = "SELECT * FROM money_categories ORDER BY kind ASC, sort_order ASC, name ASC";
  const existing = preloaded ?? (await ws.all(select));
  const ids = new Set(existing.map((r) => r.id));
  const names = new Set(existing.map((r) => `${r.kind}:${str(r.name).replace(/\s+/g, " ").trim().toLowerCase()}`));
  const at = now();
  const missing: Stmt[] = [];
  for (const [kind, prefix, defaults] of [
    ["expense", "CAT-E", DEFAULT_EXPENSE_CATEGORIES],
    ["income", "CAT-I", DEFAULT_INCOME_SOURCES],
  ] as const) {
    for (const [i, { name, color }] of defaults.entries()) {
      const id = prefix + String(i + 1).padStart(2, "0");
      if (ids.has(id) || names.has(`${kind}:${name.toLowerCase()}`)) continue;
      // Another initializer may have finished since the summary read.
      missing.push({
        sql: `INSERT OR IGNORE INTO money_categories (id, name, kind, color, is_default, archived, sort_order, created_at)
              SELECT ?, ?, ?, ?, 1, 0, ?, ? WHERE NOT EXISTS (
                SELECT 1 FROM money_categories WHERE kind = ? AND LOWER(TRIM(name)) = LOWER(?)
              )`,
        args: [id, name, kind, color, (i + 1) * 10, at, kind, name],
      });
    }
  }
  if (!missing.length) return existing.map(categoryView);
  const results = await ws.tx([...missing, { sql: select }]);
  return (results[missing.length] ?? []).map(categoryView);
}

export function categoryView(r: Row): MoneyCategoryView {
  return {
    id: str(r.id),
    name: str(r.name),
    kind: str(r.kind) === "income" ? "income" : "expense",
    color: str(r.color),
    is_default: num(r.is_default) === 1,
    archived: num(r.archived) === 1,
    sort_order: num(r.sort_order),
  };
}

export async function addCategory(
  ws: Db,
  input: { name: unknown; kind: unknown; color?: unknown },
): Promise<MoneyCategoryView> {
  await ensureDefaultCategories(ws);
  const name = checkText(input.name, "name", 60, true);
  const kind = input.kind === "income" ? "income" : input.kind === "expense" ? "expense" : null;
  if (!kind) throw new HttpError(422, "invalid", "kind must be 'expense' or 'income'.");
  const color = checkText(input.color, "color", 24) || "gray";
  const existing = await ws.one("SELECT * FROM money_categories WHERE LOWER(name) = LOWER(?) AND kind = ?", [
    name,
    kind,
  ]);
  if (existing) return categoryView(existing);
  const id = await nextMoneyId(ws, "CAT", "money_categories", 3);
  await ws.run(
    "INSERT INTO money_categories (id, name, kind, color, is_default, archived, sort_order, created_at) VALUES (?, ?, ?, ?, 0, 0, 200, ?)",
    [id, name, kind, color, now()],
  );
  const row = await ws.one("SELECT * FROM money_categories WHERE id = ?", [id]);
  return categoryView(row ?? {});
}

// ---- Accounts (Money Locations) ----

// SQLite gives one SELECT a single read snapshot. Keep the *same* balance expression
// for list/summary and the reconciliation write guard; transfers affect both ends here.
const ACCOUNT_BALANCE = `a.opening_balance_minor
  + COALESCE((SELECT SUM(CASE kind
        WHEN 'expense' THEN -amount_minor
        WHEN 'income' THEN amount_minor
        WHEN 'refund' THEN amount_minor
        WHEN 'adjustment' THEN amount_minor
        WHEN 'transfer' THEN -(amount_minor + fee_minor)
        ELSE 0 END)
      FROM money_transactions WHERE deleted_at IS NULL AND account_id = a.id), 0)
  + COALESCE((SELECT SUM(amount_minor) FROM money_transactions
      WHERE deleted_at IS NULL AND kind = 'transfer' AND to_account_id = a.id), 0)`;

const ACCOUNT_PROJECTION = `SELECT a.*, ${ACCOUNT_BALANCE} AS balance_minor,
    COALESCE(e.total, 0) AS earmarked_minor
  FROM money_accounts a LEFT JOIN (
    SELECT account_id, SUM(amount_minor) AS total FROM money_savings_contributions
    WHERE deleted_at IS NULL AND kind = 'earmark' AND account_id IS NOT NULL GROUP BY account_id
  ) e ON e.account_id = a.id`;

export function accountListStatement(includeArchived: boolean): Stmt {
  return {
    sql: `${ACCOUNT_PROJECTION} ${includeArchived ? "" : "WHERE a.archived = 0"}
          ORDER BY CASE a.type WHEN 'bank' THEN 1 WHEN 'mfs' THEN 2 WHEN 'cash' THEN 3 WHEN 'savings' THEN 4 WHEN 'dps_fdr' THEN 5 ELSE 6 END, a.name ASC`,
  };
}

export function accountView(r: Row): MoneyAccountView {
  const balance = num(r.balance_minor);
  const earmarked = Math.max(0, num(r.earmarked_minor));
  return {
    id: str(r.id),
    name: str(r.name),
    aliases: parseJsonStrings(r.aliases_json),
    type: str(r.type) as MoneyAccountType,
    currency: str(r.currency) || "BDT",
    opening_balance_minor: num(r.opening_balance_minor),
    balance_minor: balance,
    earmarked_minor: earmarked,
    available_minor: balance - earmarked,
    credit_limit_minor: num(r.credit_limit_minor),
    statement_day: r.statement_day === null || r.statement_day === undefined ? null : num(r.statement_day),
    due_day: r.due_day === null || r.due_day === undefined ? null : num(r.due_day),
    archived: num(r.archived) === 1,
    revision: num(r.revision) || 1,
    created_at: str(r.created_at),
    updated_at: str(r.updated_at),
  };
}

export async function listAccounts(ws: Db, opts?: { includeArchived?: boolean }): Promise<MoneyAccountView[]> {
  return (await ws.all(accountListStatement(opts?.includeArchived === true).sql)).map(accountView);
}

export function computeLocations(
  accounts: MoneyAccountView[],
  unassignedOutflowMinor: number,
  unassignedCount: number,
): MoneyLocationBreakdown {
  let bank = 0;
  let mfs = 0;
  let cash = 0;
  let savings = 0;
  let creditCard = 0;
  for (const a of accounts) {
    if (a.archived) continue;
    if (a.type === "bank") bank += a.balance_minor;
    else if (a.type === "mfs") mfs += a.balance_minor;
    else if (a.type === "cash") cash += a.balance_minor;
    else if (a.type === "savings" || a.type === "dps_fdr") savings += a.balance_minor;
    else if (a.type === "credit_card") creditCard += a.balance_minor;
  }
  return {
    bank_minor: bank,
    mfs_minor: mfs,
    cash_minor: cash,
    savings_minor: savings,
    credit_card_minor: creditCard,
    liquid_minor: bank + mfs + cash,
    unassigned_outflow_minor: unassignedOutflowMinor,
    unassigned_count: unassignedCount,
  };
}

/** Resolves an account by ID, exact name, alias, or unambiguous location type ("cash", "bank", "mfs"). */
export function resolveAccountFromList(
  accounts: MoneyAccountView[],
  ref: string | null | undefined,
  opts?: { allowArchived?: boolean },
): MoneyAccountView | null {
  const q = (ref ?? "").trim();
  if (!q) return null;
  const low = q.toLowerCase();
  const pool = opts?.allowArchived ? accounts : accounts.filter((a) => !a.archived);
  const byId = pool.find((a) => a.id.toLowerCase() === low);
  if (byId) return byId;
  const byName = pool.filter((a) => a.name.trim().toLowerCase() === low);
  if (byName.length > 1) return null;
  if (byName[0]) return byName[0];
  const byAlias = pool.filter((a) => a.aliases.some((alias) => alias.trim().toLowerCase() === low));
  if (byAlias.length > 1) return null;
  if (byAlias[0]) return byAlias[0];
  const typeMap: Record<string, MoneyAccountType> = {
    bank: "bank",
    mfs: "mfs",
    "mobile banking": "mfs",
    mobile: "mfs",
    cash: "cash",
    wallet: "cash",
    savings: "savings",
    dps: "dps_fdr",
    fdr: "dps_fdr",
    card: "credit_card",
    "credit card": "credit_card",
  };
  const mappedType = typeMap[low];
  if (mappedType) {
    const byType = pool.filter((a) => a.type === mappedType);
    if (byType.length === 1) return byType[0] ?? null;
  }
  const partial = pool.filter(
    (a) => a.name.toLowerCase().includes(low) || a.aliases.some((al) => al.toLowerCase().includes(low)),
  );
  if (partial.length === 1) return partial[0] ?? null;
  return null;
}

// SQLite LOWER is ASCII-only. Check names in JS and guard the exact ordered
// identity set in the write transaction, so a concurrent rename cannot invalidate it.
const ACTIVE_NAMES = `SELECT json_group_array(json_array(id, name)) AS names
  FROM (SELECT id, name FROM money_accounts WHERE archived = 0 ORDER BY id)`;

async function accountNameGuard(ws: Db, name: string, ownId?: string): Promise<Stmt> {
  const snapshot = str((await ws.one(ACTIVE_NAMES))?.names);
  const names: [string, string][] = JSON.parse(snapshot);
  const key = name.trim().toLowerCase();
  const dup = names.find(([id, active]) => id !== ownId && active.trim().toLowerCase() === key);
  if (dup) throw new HttpError(409, "duplicate", `An active account named '${name}' already exists (${dup[0]}).`);
  return { sql: `(${ACTIVE_NAMES}) = ?`, args: [snapshot] };
}

async function writeAccount(ws: Db, id: string, write: Stmt, audit: Stmt, guard?: Stmt): Promise<MoneyAccountView> {
  let result: Row[][];
  try {
    result = await ws.tx([write, audit, { sql: `${ACCOUNT_PROJECTION} WHERE a.id = ?`, args: [id] }], guard);
  } catch (err) {
    if (err instanceof DbError && err.guard)
      throw new HttpError(409, "conflict", "Accounts changed. Reload and retry.");
    throw err;
  }
  if (!result[0]?.[0]) throw new HttpError(409, "conflict", `Account ${id} changed. Reload and retry.`);
  const found = result[2]?.[0];
  if (!found) throw new HttpError(500, "missing", "Failed to reload account.");
  return accountView(found);
}

export async function saveAccount(
  ws: Db,
  settings: Settings,
  input: {
    id?: unknown;
    name?: unknown;
    type?: unknown;
    aliases?: unknown;
    opening_balance_minor?: unknown;
    opening_balance?: unknown;
    credit_limit_minor?: unknown;
    credit_limit?: unknown;
    statement_day?: unknown;
    due_day?: unknown;
    archived?: unknown;
  },
  actor = "web",
): Promise<MoneyAccountView> {
  const idStr = typeof input.id === "string" ? input.id.trim() : "";
  const existing = idStr ? await ws.one("SELECT * FROM money_accounts WHERE id = ?", [idStr]) : undefined;
  if (idStr && !existing) throw new HttpError(404, "not_found", `Account ${idStr} was not found.`);

  const name = input.name !== undefined ? checkText(input.name, "name", 80, true) : existing ? str(existing.name) : "";
  if (!name) throw new HttpError(422, "invalid", "name is required.");
  const type = (
    input.type !== undefined ? String(input.type ?? "").trim() : existing ? str(existing.type) : ""
  ) as MoneyAccountType;
  if (!(MONEY_ACCOUNT_TYPES as readonly string[]).includes(type)) {
    throw new HttpError(422, "invalid", `type must be one of: ${MONEY_ACCOUNT_TYPES.join(", ")}.`);
  }
  const aliases =
    input.aliases !== undefined
      ? Array.isArray(input.aliases)
        ? input.aliases
            .filter((x): x is string => typeof x === "string" && Boolean(x.trim()))
            .map((x) => x.trim().slice(0, 40))
        : typeof input.aliases === "string"
          ? input.aliases
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
              .slice(0, 12)
          : []
      : existing
        ? parseJsonStrings(existing.aliases_json)
        : [];

  const hasOpening =
    (input.opening_balance_minor !== undefined &&
      input.opening_balance_minor !== null &&
      input.opening_balance_minor !== "") ||
    (input.opening_balance !== undefined && input.opening_balance !== null && input.opening_balance !== "");
  const openingMinor = hasOpening
    ? parseMinor(input.opening_balance_minor, input.opening_balance, "opening_balance", {
        allowZero: true,
        allowNegative: true,
      })
    : existing
      ? num(existing.opening_balance_minor)
      : 0;

  const hasLimit =
    (input.credit_limit_minor !== undefined && input.credit_limit_minor !== null && input.credit_limit_minor !== "") ||
    (input.credit_limit !== undefined && input.credit_limit !== null && input.credit_limit !== "");
  const limitMinor = hasLimit
    ? parseMinor(input.credit_limit_minor, input.credit_limit, "credit_limit", { allowZero: true })
    : existing
      ? num(existing.credit_limit_minor)
      : 0;

  const checkDay = (v: unknown, field: string, fallback: number | null): number | null => {
    if (v === undefined) return fallback;
    if (v === null || v === "") return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 31) throw new HttpError(422, "invalid", `${field} must be 1..31.`);
    return n;
  };
  const existingStmtDay =
    existing && existing.statement_day !== null && existing.statement_day !== undefined
      ? num(existing.statement_day)
      : null;
  const existingDueDay =
    existing && existing.due_day !== null && existing.due_day !== undefined ? num(existing.due_day) : null;
  const statementDay = checkDay(input.statement_day, "statement_day", existingStmtDay);
  const dueDay = checkDay(input.due_day, "due_day", existingDueDay);
  const at = now();

  if (idStr && existing) {
    const archived = input.archived === undefined ? num(existing.archived) : input.archived ? 1 : 0;
    return writeAccount(
      ws,
      idStr,
      {
        sql: `UPDATE money_accounts
              SET name = ?, aliases_json = ?, type = ?, opening_balance_minor = ?, credit_limit_minor = ?,
                  statement_day = ?, due_day = ?, archived = ?, revision = revision + 1, updated_at = ?
              WHERE id = ? AND revision = ? RETURNING id`,
        args: [
          name,
          JSON.stringify(aliases),
          type,
          openingMinor,
          limitMinor,
          statementDay,
          dueDay,
          archived,
          at,
          idStr,
          num(existing.revision),
        ],
      },
      moneyAuditStatement("account", idStr, actor, "update", `Updated account ${name} (${type})`, at, true),
      archived ? undefined : await accountNameGuard(ws, name, idStr),
    );
  }

  const guard = await accountNameGuard(ws, name);
  const id = await nextMoneyId(ws, "ACC", "money_accounts", 3);
  return writeAccount(
    ws,
    id,
    {
      sql: `INSERT INTO money_accounts
       (id, name, aliases_json, type, currency, opening_balance_minor, credit_limit_minor, statement_day, due_day, archived, revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?) RETURNING id`,
      args: [
        id,
        name,
        JSON.stringify(aliases),
        type,
        (settings.money?.currency || "BDT").toUpperCase(),
        openingMinor,
        limitMinor,
        statementDay,
        dueDay,
        at,
        at,
      ],
    },
    moneyAuditStatement("account", id, actor, "create", `Created ${type} account ${name}`, at, true),
    guard,
  );
}

export async function archiveAccount(ws: Db, id: string, archived: boolean, actor = "web"): Promise<MoneyAccountView> {
  const existing = await ws.one("SELECT * FROM money_accounts WHERE id = ?", [id]);
  if (!existing) throw new HttpError(404, "not_found", `Account ${id} was not found.`);
  const at = now();
  const name = str(existing.name);
  return writeAccount(
    ws,
    id,
    {
      sql: `UPDATE money_accounts SET archived = ?, revision = revision + 1, updated_at = ?
          WHERE id = ? AND revision = ? RETURNING id`,
      args: [archived ? 1 : 0, at, id, num(existing.revision)],
    },
    moneyAuditStatement(
      "account",
      id,
      actor,
      archived ? "archive" : "unarchive",
      `${archived ? "Archived" : "Restored"} ${name}`,
      at,
      true,
    ),
    archived ? undefined : await accountNameGuard(ws, name, id),
  );
}

type ReconcileResult = { account: MoneyAccountView; adjustment: MoneyTransactionView | null; delta_minor: number };

// A key owns either a posting or an entry in the existing workspace-wide Money operation
// registry, never both. A zero-delta reconciliation also needs a receipt: a later expense
// must not turn the retry of an acknowledged no-op into a new adjustment.
function reconcileReceiptPrefix(accountId: string, target: number): string {
  return `reconcile:${accountId}:${target}:`;
}

async function priorReconciliation(
  ws: Db,
  opId: string | null,
  accountId: string,
  target: number,
): Promise<ReconcileResult | null> {
  if (!opId) return null;
  const prior = await ws.one(
    `SELECT (SELECT value FROM money_meta WHERE key = ?) AS receipt,
            (SELECT id FROM money_transactions WHERE op_id = ?) AS posting`,
    [cashlessMoneyKey(opId), opId],
  );
  const value = str(prior?.receipt);
  const prefix = reconcileReceiptPrefix(accountId, target);
  if (prior?.posting || (value && !value.startsWith(prefix))) {
    throw new HttpError(409, "operation_conflict", "This operation key already belongs to a different Money action.");
  }
  if (!value) return null;
  // The initial account lookup may predate the winning commit. Return a coherent
  // current account projection, not the stale preflight account or a fabricated target.
  const current = await ws.one(`${ACCOUNT_PROJECTION} WHERE a.id = ?`, [accountId]);
  if (!current) throw unverifiedEffect(accountId);
  const account = accountView(current);
  const id = value.slice(prefix.length);
  if (!id) return { account, adjustment: null, delta_minor: 0 };
  // Don't repost or claim an old adjustment is still in effect if it was edited or undone.
  const row = await ws.one(
    "SELECT * FROM money_transactions WHERE id = ? AND kind = 'adjustment' AND account_id = ? AND deleted_at IS NULL AND revision = 1",
    [id, account.id],
  );
  if (!row) throw unverifiedEffect(id);
  return {
    account,
    adjustment: txView(row, new Map([[account.id, account.name]])),
    delta_minor: num(row.amount_minor),
  };
}

export async function reconcileAccount(
  ws: Db,
  settings: Settings,
  accountRef: string,
  actualInput: { actual_balance_minor?: unknown; actual_balance?: unknown; note?: unknown; op_id?: unknown },
  actor = "web",
): Promise<ReconcileResult> {
  const actual = parseMinor(actualInput.actual_balance_minor, actualInput.actual_balance, "actual_balance", {
    allowZero: true,
    allowNegative: true,
  });
  const opId = moneyOpId(actualInput.op_id);
  const accounts = await listAccounts(ws, { includeArchived: true });
  const acc =
    resolveAccountFromList(accounts, accountRef) ??
    resolveAccountFromList(accounts, accountRef, { allowArchived: true });
  const notFound = () => new HttpError(404, "not_found", `Active account '${accountRef}' was not found.`);
  if (!acc) throw notFound();
  const prior = await priorReconciliation(ws, opId, acc.id, actual);
  if (prior) return prior;
  if (acc.archived) throw notFound();
  const delta = actual - acc.balance_minor;
  if (!delta && !opId) return { account: acc, adjustment: null, delta_minor: 0 };

  const guards: Stmt[] = [
    {
      sql: `EXISTS (SELECT 1 FROM money_accounts a WHERE a.id = ? AND a.archived = 0 AND a.revision = ? AND (${ACCOUNT_BALANCE}) = ?)`,
      args: [acc.id, acc.revision, acc.balance_minor],
    },
  ];
  if (opId) guards.push(unusedMoneyOperation(opId));
  const condition = guards.map((g) => `(${g.sql})`).join(" AND ");
  const conditionArgs = guards.flatMap((g) => g.args ?? []);
  const writes: Stmt[] = [];
  let id = "";
  if (delta) {
    parseMinor(delta, undefined, "amount", { allowNegative: true }); // Same per-posting bounds as manual adjustments.
    const note =
      checkText(actualInput.note, "note", 300) ||
      `Balance reconciliation (${formatMinor(acc.balance_minor, acc.currency)} -> ${formatMinor(actual, acc.currency)})`;
    const day = todayInTz(settings.user.timezone || "UTC");
    const at = now();
    const currency = (settings.money?.currency || "BDT").toUpperCase();
    id = await nextMoneyId(ws, "TX", "money_transactions", 4);
    writes.push(
      {
        sql: `INSERT INTO money_transactions
              (id, kind, amount_minor, currency, account_id, category, merchant, note, occurred_on, budget_month, posting_scope, created_at, updated_at)
              SELECT ?, 'adjustment', ?, ?, ?, 'Reconciliation', ?, ?, ?, ?, 'ledger', ?, ?
              WHERE ${condition} RETURNING *`,
        args: [id, delta, currency, acc.id, acc.name, note, day, monthOf(day), at, at, ...conditionArgs],
      },
      moneyAuditStatement(
        "transaction",
        id,
        actor,
        "create",
        `adjustment ${formatMinor(delta, currency)} (Reconciliation) [${acc.name}]`,
        at,
        true,
      ),
    );
  }
  if (opId) {
    writes.push({
      // With an adjustment, the preceding audit inserted exactly one row iff the
      // guarded posting succeeded. With no adjustment the key itself is the first write.
      sql: `INSERT INTO money_meta (key, value) SELECT ?, ? WHERE ${id ? "changes() = 1" : condition} RETURNING key`,
      args: [cashlessMoneyKey(opId), reconcileReceiptPrefix(acc.id, actual) + id, ...(id ? [] : conditionArgs)],
    });
  }
  writes.push({ sql: `${ACCOUNT_PROJECTION} WHERE a.id = ?`, args: [acc.id] });

  // BEGIN IMMEDIATE serializes the financial condition and all subsequent effects. Empty
  // RETURNING means the predicate was false; a real database error rolls back and throws.
  // No later balance read (including a change followed by its opposite) diagnoses the outcome.
  const results = await ws.tx(writes);
  const row = results.at(-1)?.[0];
  if (!row || !results[0]) throw new DbError("Missing reconciliation result");
  const account = accountView(row);
  const claimed = results[0][0];
  if (!claimed) {
    const winner = await priorReconciliation(ws, opId, acc.id, actual);
    if (winner) return winner;
    if (!opId && !account.archived && account.balance_minor === actual) {
      return { account, adjustment: null, delta_minor: 0 };
    }
    throw new HttpError(409, "balance_changed", "The account changed. Check its current balance and retry.");
  }
  return {
    account,
    adjustment: id ? txView(claimed, new Map([[acc.id, acc.name]])) : null,
    delta_minor: delta,
  };
}

// ---- Transactions ----

export function txView(r: Row, accountNames: Map<string, string>): MoneyTransactionView {
  const accountId = r.account_id ? str(r.account_id) : null;
  const toAccountId = r.to_account_id ? str(r.to_account_id) : null;
  return {
    id: str(r.id),
    kind: str(r.kind) as MoneyTxKind,
    amount_minor: num(r.amount_minor),
    currency: str(r.currency),
    fee_minor: num(r.fee_minor),
    account_id: accountId,
    account_name: accountId ? (accountNames.get(accountId) ?? accountId) : "Unassigned",
    to_account_id: toAccountId,
    to_account_name: toAccountId ? (accountNames.get(toAccountId) ?? toAccountId) : "",
    category: str(r.category) || "Other",
    merchant: str(r.merchant),
    note: str(r.note),
    tags: parseJsonStrings(r.tags_json),
    occurred_on: str(r.occurred_on),
    budget_month: str(r.budget_month),
    planned_expense_id: r.planned_expense_id ? str(r.planned_expense_id) : null,
    bill_id: r.bill_id ? str(r.bill_id) : null,
    iou_id: r.iou_id ? str(r.iou_id) : null,
    goal_id: r.goal_id ? str(r.goal_id) : null,
    split_group_id: r.split_group_id ? str(r.split_group_id) : null,
    deleted_at: r.deleted_at ? str(r.deleted_at) : null,
    revision: num(r.revision) || 1,
    created_at: str(r.created_at),
    updated_at: str(r.updated_at),
  };
}

export function autoBudgetMonth(
  kind: MoneyTxKind,
  category: string,
  occurredOn: string,
  earlySalaryDay: number,
): string {
  const occMonth = monthOf(occurredOn);
  const occDay = Number(occurredOn.slice(8, 10));
  if (kind === "income" && category.toLowerCase() === "salary" && occDay >= earlySalaryDay) {
    return addMonths(occMonth, 1);
  }
  return occMonth;
}

/** A domain posting supplies its parent write, not a second-phase callback. */
type DomainPosting =
  | { operation: "savings_transfer"; target: string }
  | {
      operation: ParentOperation;
      target: string;
      guard: Stmt;
      advance: (at: string, txId: string, accountId: string | null) => Stmt; // INSERT/UPDATE ... RETURNING *
      audit: (at: string) => Stmt;
      linkedWrites?: Stmt[];
    };

const ACTIVE_GOAL_FOR_ACCOUNT =
  "SELECT id FROM money_savings_goals WHERE status = 'active' AND linked_account_id = ? LIMIT 1";

function billPostingGuard(
  occurrence: Stmt,
  source: MoneyAccountView | null,
  dest: MoneyAccountView | null,
  savingsAccount: string | null,
  goal: string | null,
): Stmt {
  if (!source || !dest) return occurrence; // ordinary bill expense
  const activeEndpoint = "EXISTS (SELECT 1 FROM money_accounts WHERE id = ? AND type = ? AND archived = 0)";
  const conditions = [occurrence.sql, activeEndpoint, activeEndpoint];
  const args = [...(occurrence.args ?? []), source.id, source.type, dest.id, dest.type];
  if (savingsAccount) {
    // The same selection as posting preflight, including NULL (no applicable active goal).
    conditions.push(`(${ACTIVE_GOAL_FOR_ACCOUNT}) IS ?`);
    args.push(savingsAccount, goal);
  }
  return { sql: conditions.join(" AND "), args };
}

export function moneyOpId(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : null;
}

// Keep the original storage prefix so existing covered-plan receipts retain their keys.
// Values identify a covered plan or a tagged IOU, virtual savings contribution, or reconciliation.
export function cashlessMoneyKey(opId: string): string {
  return `plan-finalization:${opId}`;
}

export function unusedMoneyOperation(opId: string): Stmt {
  return {
    sql: "NOT EXISTS (SELECT 1 FROM money_meta WHERE key = ?) AND NOT EXISTS (SELECT 1 FROM money_transactions WHERE op_id = ?)",
    args: [cashlessMoneyKey(opId), opId],
  };
}

/** The public ledger accepts intent only. Domain identities never arrive through this argument. */
export function logTransaction(
  ws: Db,
  settings: Settings,
  raw: unknown,
  actor = "web",
  preloadedAccounts?: MoneyAccountView[],
  fixedAccountIds = false,
) {
  const input = projectTransaction(raw);
  input.op_id = postingKey(input.op_id);
  return writeTransaction(ws, settings, input, null, actor, preloadedAccounts, fixedAccountIds);
}

/** Separate internal channel for the validated target selected by a dedicated domain operation. */
export async function logDomainTransaction(
  ws: Db,
  settings: Settings,
  input: ReturnType<typeof projectTransaction>,
  link: DomainPosting,
  actor: string,
  preloadedAccounts?: MoneyAccountView[],
) {
  const result = await writeTransaction(ws, settings, input, link, actor, preloadedAccounts);
  if (result.deduped) {
    // An IOU creation retry has just allocated an unused prospective ID. Verify the original instead.
    const target = link.operation === "iou_origin" ? result.transaction.iou_id : link.target;
    if (!target) throw unverifiedEffect(result.transaction.id);
    await requireCompletedLink(ws, result.transaction.id, { operation: link.operation, target });
  }
  return result;
}

async function writeTransaction(
  ws: Db,
  settings: Settings,
  input: ReturnType<typeof projectTransaction>,
  link: DomainPosting | null,
  actor: string,
  preloadedAccounts?: MoneyAccountView[],
  fixedAccountIds = false,
): Promise<{
  transaction: MoneyTransactionView;
  advancedParent?: Row;
  duplicate_warning?: string;
  created_ious?: string[];
  deduped?: boolean;
}> {
  const kind = String(input.kind ?? "")
    .trim()
    .toLowerCase() as MoneyTxKind;
  if (!(MONEY_TX_KINDS as readonly string[]).includes(kind)) {
    throw new HttpError(422, "invalid", `kind must be one of: ${MONEY_TX_KINDS.join(", ")}.`);
  }

  const opId = moneyOpId(input.op_id);
  const accounts = preloadedAccounts ?? (await listAccounts(ws, { includeArchived: true }));
  const nameMap = new Map(accounts.map((a) => [a.id, a.name]));
  const replay = async (row: Row) => {
    if (!link) {
      if (!isLedgerReplay(row) || row.deleted_at) throw unverifiedEffect(str(row.id));
      await transactionEffects(ws, row);
    }
    return { transaction: txView(row, nameMap), deduped: true };
  };
  // A key is owned either by a ledger row or by a no-cash operation. All writers
  // claim both key spaces inside BEGIN IMMEDIATE; concurrent callers cannot occupy both.
  const contextChanged = () =>
    new HttpError(
      409,
      "posting_context_changed",
      "An original batch account is no longer available. No new posting was made for this item.",
    );
  async function commitPosting(stmts: Stmt[], claim?: Stmt) {
    if (!opId) return ws.tx(stmts, claim);
    const free = unusedMoneyOperation(opId);
    // For a staged batch, account IDs are immutable but eligibility may change after
    // preflight. Check it in the transaction that will actually publish the posting.
    const fixed = fixedAccountIds
      ? [input.account_id, input.to_account_id].filter((id): id is string => typeof id === "string" && !!id)
      : [];
    const active = fixed.map(() => "EXISTS (SELECT 1 FROM money_accounts WHERE id = ? AND archived = 0)");

    try {
      return await ws.tx(stmts, {
        sql: [...(claim ? [`(${claim.sql})`] : []), free.sql, ...active].join(" AND "),
        args: [...(claim?.args ?? []), ...(free.args ?? []), ...fixed],
      });
    } catch (err) {
      if (err instanceof DbError && (err.guard || /unique/i.test(err.message))) {
        const [finalized, posted] = await ws.many([
          { sql: "SELECT value FROM money_meta WHERE key = ?", args: [cashlessMoneyKey(opId)] },
          { sql: "SELECT * FROM money_transactions WHERE op_id = ?", args: [opId] },
        ]);
        if (finalized?.[0]) throw unverifiedEffect(str(finalized[0].value));
        if (posted?.[0]) return replay(posted[0]);
        if (fixed.length && err.guard && !claim) throw contextChanged();
      }
      throw err;
    }
  }
  // Dedicated payments check the key before validating mutable defaults or a closed obligation.
  if (opId && !(link && "advance" in link)) {
    const existing = await ws.one("SELECT * FROM money_transactions WHERE op_id = ?", [opId]);
    if (existing) {
      return replay(existing);
    }
  }

  const amountMinor = parseMinor(input.amount_minor, input.amount, "amount", {
    allowZero: false,
    allowNegative: kind === "adjustment",
  });
  const hasFee =
    (input.fee_minor !== undefined && input.fee_minor !== null && input.fee_minor !== "") ||
    (input.fee !== undefined && input.fee !== null && input.fee !== "");
  const feeMinor = hasFee ? parseMinor(input.fee_minor, input.fee, "fee", { allowZero: true }) : 0;
  if (feeMinor > 0 && kind !== "transfer") {
    throw new HttpError(422, "invalid", "fee is only supported on transfer/withdrawal transactions.");
  }

  // A staged batch selected account IDs before its first posting. Never
  // resolve an archived/missing captured ID through a different account's name or alias.
  const resolve = (ref: string, allowArchived = false) =>
    fixedAccountIds
      ? (accounts.find((a) => a.id === ref && (allowArchived || !a.archived)) ?? null)
      : resolveAccountFromList(accounts, ref, { allowArchived });
  const accRef =
    typeof input.account_id === "string" && input.account_id.trim()
      ? input.account_id.trim()
      : typeof input.account === "string" && input.account.trim()
        ? input.account.trim()
        : "";
  let accountId: string | null = null;
  let sourceAcc: MoneyAccountView | null = null;
  if (accRef) {
    const acc = resolve(accRef);
    if (!acc) {
      if (fixedAccountIds) throw contextChanged();
      const archived = resolve(accRef, true);
      if (archived?.archived) {
        throw new HttpError(
          422,
          "invalid",
          `Account '${archived.name}' is archived. Unarchive it or choose an active account.`,
        );
      }
      throw new HttpError(
        422,
        "invalid",
        `Account '${accRef}' was not found. Create it first or omit to leave Unassigned.`,
      );
    }
    accountId = acc.id;
    sourceAcc = acc;
  }

  let toAccountId: string | null = null;
  let destAcc: MoneyAccountView | null = null;
  const toRef =
    typeof input.to_account_id === "string" && input.to_account_id.trim()
      ? input.to_account_id.trim()
      : typeof input.to_account === "string" && input.to_account.trim()
        ? input.to_account.trim()
        : "";
  if (kind === "transfer") {
    if (!accountId) throw new HttpError(422, "invalid", "Transfers/withdrawals require a source account.");
    if (toRef) {
      const toAcc = resolve(toRef);
      if (!toAcc) {
        if (fixedAccountIds) throw contextChanged();
        const archived = resolve(toRef, true);
        if (archived?.archived) {
          throw new HttpError(422, "invalid", `Destination account '${archived.name}' is archived.`);
        }
        throw new HttpError(422, "invalid", `Destination account '${toRef}' was not found.`);
      }
      toAccountId = toAcc.id;
      destAcc = toAcc;
    } else {
      const cashAccs = accounts.filter((a) => !a.archived && a.type === "cash");
      if (cashAccs.length === 1 && cashAccs[0]) {
        toAccountId = cashAccs[0].id;
        destAcc = cashAccs[0];
      } else {
        throw new HttpError(422, "invalid", "Transfers require a destination account (to_account).");
      }
    }
    if (accountId === toAccountId) {
      throw new HttpError(422, "invalid", "Source and destination accounts cannot be the same.");
    }
  } else if (kind === "adjustment" && !accountId) {
    throw new HttpError(422, "invalid", "Adjustments require an account.");
  }

  const today = todayInTz(settings.user.timezone || "UTC");
  const occurredOn =
    typeof input.occurred_on === "string" && input.occurred_on.trim() ? input.occurred_on.trim() : today;
  if (!isValidIsoDate(occurredOn)) throw new HttpError(422, "invalid", "occurred_on must be YYYY-MM-DD.");

  const category =
    checkText(input.category, "category", 60) ||
    (kind === "income" ? "Other" : kind === "transfer" ? "Transfer" : "Other");
  const merchant = checkText(input.merchant ?? input.source, "merchant", 120);
  const note = checkText(input.note, "note", 500);
  const tags = normalizeTags(input.tags);

  const earlyDay = settings.money?.early_salary_day ?? 18;
  let budgetMonth =
    typeof input.budget_month === "string" && input.budget_month.trim() ? input.budget_month.trim() : "";
  if (budgetMonth) {
    if (!isValidYearMonth(budgetMonth)) throw new HttpError(422, "invalid", "budget_month must be YYYY-MM.");
  } else {
    budgetMonth = autoBudgetMonth(kind, category, occurredOn, earlyDay);
  }

  let duplicateWarning: string | undefined;
  if (input.allow_duplicate !== true && kind !== "adjustment") {
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
    const dupRow = await ws.one(
      `SELECT id FROM money_transactions
       WHERE deleted_at IS NULL AND kind = ? AND amount_minor = ?
         AND COALESCE(account_id, '') = COALESCE(?, '')
         AND LOWER(merchant) = LOWER(?) AND created_at >= ?
       LIMIT 1`,
      [kind, amountMinor, accountId, merchant, fiveMinAgo],
    );
    if (dupRow) {
      duplicateWarning = `Possible duplicate of ${str(dupRow.id)} logged within the last 5 minutes.`;
    }
  }

  const at = now();
  const currency = (settings.money?.currency || "BDT").toUpperCase();
  const plannedExpenseId = link?.operation === "plan_payment" ? link.target : null;
  const billId = link?.operation === "bill_payment" ? link.target : null;
  const iouId = link?.operation === "iou_origin" || link?.operation === "iou_repayment" ? link.target : null;
  const goalId = link?.operation === "savings_transfer" ? link.target : null;

  const splitWith = Array.isArray(input.split_with)
    ? input.split_with.filter((p) => p && typeof p === "object" && String(p.person ?? "").trim())
    : [];
  if (!link && splitWith.length > 0 && kind === "expense") {
    const splitGroupId = newGroupId("SPL");
    const participantShares: { person: string; share_minor: number }[] = [];
    const anyExplicit = splitWith.some((p) => p.amount_minor !== undefined || p.amount !== undefined);
    if (anyExplicit) {
      for (const p of splitWith) {
        const share = parseMinor(p.amount_minor, p.amount, `split_with(${p.person})`);
        participantShares.push({ person: checkText(p.person, "person", 80, true), share_minor: share });
      }
    } else {
      const totalPeople = splitWith.length + 1;
      const each = Math.floor(amountMinor / totalPeople);
      if (each < 1) {
        throw new HttpError(422, "invalid", "Total amount is too small to split equally across all participants.");
      }
      for (const p of splitWith) {
        participantShares.push({ person: checkText(p.person, "person", 80, true), share_minor: each });
      }
    }
    const othersTotal = participantShares.reduce((s, p) => s + p.share_minor, 0);
    if (othersTotal >= amountMinor) {
      throw new HttpError(422, "invalid", "Others' split shares must be less than the total bill amount.");
    }
    const hasMyShare =
      (input.my_share_minor !== undefined && input.my_share_minor !== null && input.my_share_minor !== "") ||
      (input.my_share !== undefined && input.my_share !== null && input.my_share !== "");
    const myShareMinor = hasMyShare
      ? parseMinor(input.my_share_minor, input.my_share, "my_share")
      : amountMinor - othersTotal;
    if (myShareMinor + othersTotal !== amountMinor) {
      throw new HttpError(422, "invalid", "my_share + split_with shares must equal the total amount.");
    }

    const txIds = await allocMoneyIds(ws, "TX", "money_transactions", 1 + participantShares.length, 4);
    const iouIds = await allocMoneyIds(ws, "IOU", "money_ious", participantShares.length, 3);
    const mainId = txIds[0] as string;

    const stmts: Stmt[] = [
      {
        sql: `INSERT INTO money_transactions
                (id, kind, amount_minor, currency, fee_minor, account_id, to_account_id, category, merchant, note, tags_json,
                 occurred_on, budget_month, split_group_id, op_id, posting_scope, revision, created_at, updated_at)
              VALUES (?, 'expense', ?, ?, 0, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'ledger', 1, ?, ?)
              RETURNING *`,
        args: [
          mainId,
          myShareMinor,
          currency,
          accountId,
          category,
          merchant,
          note || `Split bill (total ${formatMinor(amountMinor, currency)})`,
          JSON.stringify(tags),
          occurredOn,
          budgetMonth,
          splitGroupId,
          opId,
          at,
          at,
        ],
      },
    ];

    stmts.push(receipt(mainId, "split_root", splitGroupId, myShareMinor));
    for (let i = 0; i < participantShares.length; i++) {
      const p = participantShares[i] as { person: string; share_minor: number };
      const loanTxId = txIds[i + 1] as string;
      const iouRowId = iouIds[i] as string;
      stmts.push(
        {
          sql: `INSERT INTO money_transactions
                  (id, kind, amount_minor, currency, fee_minor, account_id, to_account_id, category, merchant, note, tags_json,
                   occurred_on, budget_month, iou_id, split_group_id, revision, created_at, updated_at)
                VALUES (?, 'expense', ?, ?, 0, ?, NULL, 'Lending', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          args: [
            loanTxId,
            p.share_minor,
            currency,
            accountId,
            p.person,
            `Split share owed by ${p.person}${merchant ? ` (${merchant})` : ""}`,
            JSON.stringify(tags),
            occurredOn,
            budgetMonth,
            iouRowId,
            splitGroupId,
            at,
            at,
          ],
        },
        {
          sql: `INSERT INTO money_ious
                  (id, person, direction, principal_minor, remaining_minor, currency, is_preexisting, account_id, source_tx_id, status, note, revision, created_at, updated_at)
                VALUES (?, ?, 'owed_to_me', ?, ?, ?, 0, ?, ?, 'open', ?, 1, ?, ?)`,
          args: [
            iouRowId,
            p.person,
            p.share_minor,
            p.share_minor,
            currency,
            accountId,
            loanTxId,
            `Split${merchant ? ` @ ${merchant}` : ""}${note ? ` — ${note}` : ""}`,
            at,
            at,
          ],
        },
        receipt(loanTxId, "split_share", splitGroupId, p.share_minor, iouRowId),
      );
    }

    stmts.push({
      sql: "INSERT INTO money_audit_log (entity_type, entity_id, actor, action, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      args: [
        "transaction",
        mainId,
        actor,
        "create_split",
        `Split ${formatMinor(amountMinor, currency)} (my share ${formatMinor(myShareMinor, currency)}, ${iouIds.length} IOUs)`.slice(
          0,
          300,
        ),
        at,
      ],
    });

    const txResults = await commitPosting(stmts);
    if (!Array.isArray(txResults)) return txResults;

    const row = txResults[0]?.[0];
    return {
      transaction: txView(row ?? {}, nameMap),
      ...(duplicateWarning ? { duplicate_warning: duplicateWarning } : {}),
      created_ious: iouIds,
    };
  }

  // Determine optional savings contribution before inserting so tx + contribution commit atomically.
  // Only LIQUID <-> SAVINGS transfers qualify (never credit_card -> savings!).
  let linkedGoalId: string | null = null;
  let contribSignedMinor = 0;
  let contribAccountId: string | null = null;
  let contribNote = "";
  if (kind === "transfer" && toAccountId && destAcc && sourceAcc) {
    if (LIQUID_ACCOUNT_TYPES.has(sourceAcc.type) && SAVINGS_ACCOUNT_TYPES.has(destAcc.type)) {
      contribAccountId = toAccountId;
      linkedGoalId = goalId;
      if (!linkedGoalId) {
        const linked = await ws.one(ACTIVE_GOAL_FOR_ACCOUNT, [toAccountId]);
        if (linked) linkedGoalId = str(linked.id);
      }
      if (linkedGoalId) {
        contribSignedMinor = amountMinor;
        contribNote = note || "Transfer to savings";
      }
    } else if (SAVINGS_ACCOUNT_TYPES.has(sourceAcc.type) && LIQUID_ACCOUNT_TYPES.has(destAcc.type)) {
      contribAccountId = accountId;
      linkedGoalId = goalId;
      if (!linkedGoalId && accountId) {
        const linked = await ws.one(ACTIVE_GOAL_FOR_ACCOUNT, [accountId]);
        if (linked) linkedGoalId = str(linked.id);
      }
      if (linkedGoalId) {
        contribSignedMinor = -amountMinor;
        contribNote = note || "Withdrawal from savings";
      }
    }
  }

  const id = await nextMoneyId(ws, "TX", "money_transactions", 4);
  const stmts: Stmt[] = [
    {
      sql: `INSERT INTO money_transactions
              (id, kind, amount_minor, currency, fee_minor, account_id, to_account_id, category, merchant, note, tags_json,
               occurred_on, budget_month, planned_expense_id, bill_id, iou_id, goal_id, op_id, posting_scope, revision, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
            RETURNING *`,
      args: [
        id,
        kind,
        amountMinor,
        currency,
        feeMinor,
        accountId,
        toAccountId,
        category,
        merchant,
        note,
        JSON.stringify(tags),
        occurredOn,
        budgetMonth,
        plannedExpenseId,
        billId,
        iouId,
        linkedGoalId,
        opId,
        link?.operation ?? "ledger",
        at,
        at,
      ],
    },
  ];

  if (linkedGoalId && contribSignedMinor !== 0) {
    const scId = await nextMoneyId(ws, "SC", "money_savings_contributions", 4);
    stmts.push(
      {
        sql: `INSERT INTO money_savings_contributions (id, goal_id, month, amount_minor, kind, tx_id, account_id, note, created_at)
            VALUES (?, ?, ?, ?, 'transfer', ?, ?, ?, ?)`,
        args: [scId, linkedGoalId, budgetMonth, contribSignedMinor, id, contribAccountId, contribNote, at],
      },
      receipt(id, "savings_transfer", linkedGoalId, contribSignedMinor, scId),
    );
  }

  stmts.push(
    moneyAuditStatement(
      "transaction",
      id,
      actor,
      "create",
      `${kind} ${formatMinor(amountMinor, currency)} (${category})${accountId ? ` [${nameMap.get(accountId) ?? accountId}]` : " [Unassigned]"}`,
      at,
    ),
  );
  const payment = link && "advance" in link ? link : null;
  if (payment?.operation === "bill_payment") {
    // Capture the estimate under the occurrence guard, before the payment replaces it.
    stmts.push({
      sql: `INSERT INTO money_meta (key, value)
            SELECT 'bill-estimate:' || ?, expected_amount_minor FROM money_bills
            WHERE id = ? AND amount_kind = 'variable'`,
      args: [id, payment.target],
    });
    // Each receipt stores the exact schedule it displaced (including a snoozed soft
    // date), and the head it may reveal on undo. Never infer dates by subtracting a cycle.
    stmts.push(
      {
        sql: `INSERT INTO money_meta (key, value)
              SELECT 'bill-schedule:' || ?, json_object(
                'tx', ?, 'bill', id, 'created', created_at, 'revision', revision,
                'hard', next_due_date, 'soft', next_soft_due_date, 'head', m.value
              ) FROM money_bills LEFT JOIN money_meta m ON m.key = 'bill-head:' || id
              WHERE id = ?`,
        args: [id, id, payment.target],
      },
      {
        sql: `INSERT INTO money_meta (key, value)
              SELECT 'bill-head:' || id, (revision + 1) || ':' || ? FROM money_bills WHERE id = ?
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        args: [id, payment.target],
      },
    );
  }
  const parentIndex = stmts.length;
  if (payment) {
    stmts.push(
      payment.advance(at, id, accountId),
      receipt(id, payment.operation, payment.target, amountMinor),
      ...(payment.linkedWrites ?? []),
      payment.audit(at),
    );
    if (payment.operation === "plan_payment") {
      // Only a deliberate short final remains final when an earlier installment is undone.
      stmts.push({
        sql: `INSERT INTO money_meta (key, value)
              SELECT 'plan-short-final:' || ?, id FROM money_planned_expenses
              WHERE id = ? AND status = 'paid' AND paid_minor < estimated_minor`,
        args: [id, payment.target],
      });
    }
  }

  const guard =
    payment?.operation === "bill_payment"
      ? billPostingGuard(payment.guard, sourceAcc, destAcc, contribAccountId, linkedGoalId)
      : payment?.guard;
  const txResults = await commitPosting(stmts, guard);
  if (!Array.isArray(txResults)) return txResults;

  const row = txResults[0]?.[0];
  return {
    transaction: txView(row ?? {}, nameMap),
    ...(txResults[parentIndex]?.[0] ? { advancedParent: txResults[parentIndex][0] } : {}),
    ...(duplicateWarning ? { duplicate_warning: duplicateWarning } : {}),
  };
}

export async function editTransaction(
  ws: Db,
  settings: Settings,
  id: string,
  patch: {
    amount_minor?: unknown;
    amount?: unknown;
    fee_minor?: unknown;
    fee?: unknown;
    account_id?: unknown;
    account?: unknown;
    to_account_id?: unknown;
    to_account?: unknown;
    category?: unknown;
    merchant?: unknown;
    note?: unknown;
    tags?: unknown;
    occurred_on?: unknown;
    budget_month?: unknown;
    revision?: unknown;
  },
  actor = "web",
  unassignedOnly = false,
): Promise<MoneyTransactionView> {
  const existing = await ws.one("SELECT * FROM money_transactions WHERE id = ? AND deleted_at IS NULL", [id]);
  if (!existing) throw new HttpError(404, "not_found", `Transaction ${id} was not found.`);
  if (patch.revision !== undefined && num(existing.revision) !== Number(patch.revision)) {
    throw new HttpError(409, "conflict", `Transaction ${id} changed in another tab. Reload and retry.`);
  }
  const accounts = await listAccounts(ws, { includeArchived: true });
  const nameMap = new Map(accounts.map((a) => [a.id, a.name]));

  const kind = str(existing.kind) as MoneyTxKind;
  const amountChanged = patch.amount_minor !== undefined || patch.amount !== undefined;
  const amountMinor = amountChanged
    ? parseMinor(patch.amount_minor, patch.amount, "amount", { allowNegative: kind === "adjustment" })
    : num(existing.amount_minor);

  // Guard linked payment/IOU amount edits so domain ledgers cannot silently desync
  if (amountChanged && amountMinor !== num(existing.amount_minor)) {
    if (existing.bill_id) {
      throw new HttpError(422, "linked_edit", "Bill payment amounts cannot be changed by editing a transaction.");
    }
    if (existing.planned_expense_id || existing.iou_id || existing.split_group_id) {
      throw new HttpError(
        422,
        "linked_edit",
        "Cannot change amount on a linked planned-expense, IOU, or split transaction. Undo (delete) and re-log it instead.",
      );
    }
  }

  const feeMinor =
    patch.fee_minor !== undefined || patch.fee !== undefined
      ? parseMinor(patch.fee_minor, patch.fee, "fee", { allowZero: true })
      : num(existing.fee_minor);
  if (feeMinor > 0 && kind !== "transfer") {
    throw new HttpError(422, "invalid", "fee is only supported on transfer/withdrawal transactions.");
  }

  let accountId: string | null = existing.account_id ? str(existing.account_id) : null;
  if (patch.account_id !== undefined || patch.account !== undefined) {
    const ref = patch.account_id !== undefined ? patch.account_id : patch.account;
    if (ref === null || ref === "") {
      if (kind === "transfer" || kind === "adjustment") {
        throw new HttpError(422, "invalid", `${kind} transactions require an account.`);
      }
      accountId = null;
    } else {
      const acc = resolveAccountFromList(accounts, String(ref));
      if (!acc) {
        const arch = resolveAccountFromList(accounts, String(ref), { allowArchived: true });
        if (arch?.archived && arch.id !== accountId) {
          throw new HttpError(422, "invalid", `Account '${arch.name}' is archived.`);
        }
        if (!arch) throw new HttpError(422, "invalid", `Account '${String(ref)}' was not found.`);
        accountId = arch.id;
      } else {
        accountId = acc.id;
      }
    }
  }

  let toAccountId: string | null = existing.to_account_id ? str(existing.to_account_id) : null;
  if (patch.to_account_id !== undefined || patch.to_account !== undefined) {
    const ref = patch.to_account_id !== undefined ? patch.to_account_id : patch.to_account;
    if (ref === null || ref === "") {
      if (kind === "transfer") throw new HttpError(422, "invalid", "Transfers require a destination account.");
      toAccountId = null;
    } else {
      if (kind !== "transfer")
        throw new HttpError(422, "invalid", "to_account is only valid on transfer transactions.");
      const acc = resolveAccountFromList(accounts, String(ref));
      if (!acc) {
        const arch = resolveAccountFromList(accounts, String(ref), { allowArchived: true });
        if (arch?.archived && arch.id !== toAccountId) {
          throw new HttpError(422, "invalid", `Destination account '${arch.name}' is archived.`);
        }
        if (!arch) throw new HttpError(422, "invalid", `Destination account '${String(ref)}' was not found.`);
        toAccountId = arch.id;
      } else {
        toAccountId = acc.id;
      }
    }
  }
  if (kind === "transfer" && accountId === toAccountId) {
    throw new HttpError(422, "invalid", "Source and destination accounts cannot be the same.");
  }

  const prevCategory = str(existing.category);
  const prevOccurredOn = str(existing.occurred_on);
  const prevBudgetMonth = str(existing.budget_month);
  const prevAccountId = existing.account_id ? str(existing.account_id) : null;
  const prevToAccountId = existing.to_account_id ? str(existing.to_account_id) : null;
  const category = patch.category !== undefined ? checkText(patch.category, "category", 60, true) : prevCategory;
  const merchant = patch.merchant !== undefined ? checkText(patch.merchant, "merchant", 120) : str(existing.merchant);
  const note = patch.note !== undefined ? checkText(patch.note, "note", 500) : str(existing.note);
  const tagsJson = patch.tags !== undefined ? JSON.stringify(normalizeTags(patch.tags)) : str(existing.tags_json);
  const occurredOn =
    patch.occurred_on !== undefined ? checkText(patch.occurred_on, "occurred_on", 10, true) : prevOccurredOn;
  if (!isValidIsoDate(occurredOn)) throw new HttpError(422, "invalid", "occurred_on must be YYYY-MM-DD.");

  const earlyDay = settings.money?.early_salary_day ?? 18;
  let budgetMonth: string;
  if (patch.budget_month !== undefined) {
    budgetMonth = checkText(patch.budget_month, "budget_month", 7, true);
  } else if (occurredOn !== prevOccurredOn || category !== prevCategory) {
    const prevAuto = autoBudgetMonth(kind, prevCategory, prevOccurredOn, earlyDay);
    budgetMonth =
      prevBudgetMonth === prevAuto ? autoBudgetMonth(kind, category, occurredOn, earlyDay) : prevBudgetMonth;
  } else {
    budgetMonth = prevBudgetMonth;
  }
  if (!isValidYearMonth(budgetMonth)) throw new HttpError(422, "invalid", "budget_month must be YYYY-MM.");

  // Resolve savings-goal link & contribution changes for transfers BEFORE building atomic ws.tx
  let nextGoalId: string | null = existing.goal_id ? str(existing.goal_id) : null;
  let transferScAction:
    | { mode: "none" }
    | { mode: "delete"; scId: string }
    | { mode: "update"; scId: string; goalId: string; signedMinor: number; accId: string | null }
    | { mode: "insert"; scId: string; goalId: string; signedMinor: number; accId: string | null; note: string } = {
    mode: "none",
  };
  if (kind === "transfer") {
    const destAcc = toAccountId ? accounts.find((a) => a.id === toAccountId) : null;
    const srcAcc = accountId ? accounts.find((a) => a.id === accountId) : null;
    const isLiqToSav = Boolean(
      srcAcc && destAcc && LIQUID_ACCOUNT_TYPES.has(srcAcc.type) && SAVINGS_ACCOUNT_TYPES.has(destAcc.type),
    );
    const isSavToLiq = Boolean(
      srcAcc && destAcc && SAVINGS_ACCOUNT_TYPES.has(srcAcc.type) && LIQUID_ACCOUNT_TYPES.has(destAcc.type),
    );
    const { savings: existingSc } = await transactionEffects(ws, existing);
    if (isLiqToSav || isSavToLiq) {
      const targetSavAccId = isLiqToSav ? toAccountId : accountId;
      const targetSavChanged = isLiqToSav ? toAccountId !== prevToAccountId : accountId !== prevAccountId;
      let resolvedGoalId: string | null = null;
      if (!targetSavChanged && nextGoalId) {
        resolvedGoalId = nextGoalId;
      } else if (targetSavAccId) {
        const linked = await ws.one(
          "SELECT id FROM money_savings_goals WHERE status = 'active' AND linked_account_id = ? LIMIT 1",
          [targetSavAccId],
        );
        resolvedGoalId = linked ? str(linked.id) : null;
      }
      nextGoalId = resolvedGoalId;
      const signedMinor = isSavToLiq ? -amountMinor : amountMinor;
      if (resolvedGoalId) {
        if (existingSc) {
          transferScAction = {
            mode: "update",
            scId: str(existingSc.id),
            goalId: resolvedGoalId,
            signedMinor,
            accId: targetSavAccId,
          };
        } else {
          const newScId = await nextMoneyId(ws, "SC", "money_savings_contributions", 4);
          transferScAction = {
            mode: "insert",
            scId: newScId,
            goalId: resolvedGoalId,
            signedMinor,
            accId: targetSavAccId,
            note: note || (isSavToLiq ? "Withdrawal from savings" : "Transfer to savings"),
          };
        }
      } else if (existingSc) {
        transferScAction = { mode: "delete", scId: str(existingSc.id) };
      }
    } else {
      nextGoalId = null;
      if (existingSc) transferScAction = { mode: "delete", scId: str(existingSc.id) };
    }
  }

  const at = now();
  const stmts: Stmt[] = [
    {
      sql: `UPDATE money_transactions
            SET amount_minor = ?, fee_minor = ?, account_id = ?, to_account_id = ?, category = ?, merchant = ?,
                note = ?, tags_json = ?, occurred_on = ?, budget_month = ?, goal_id = ?, revision = revision + 1, updated_at = ?
            WHERE id = ?
            RETURNING *`,
      args: [
        amountMinor,
        feeMinor,
        accountId,
        toAccountId,
        category,
        merchant,
        note,
        tagsJson,
        occurredOn,
        budgetMonth,
        nextGoalId,
        at,
        id,
      ],
    },
  ];

  let editIndex = 0;
  if (existing.split_group_id && accountId !== prevAccountId) {
    if (!existing.iou_id) await transactionEffects(ws, existing);
    const { receivables, shares } = assignSplitShares(existing, accountId, at, unassignedOnly);
    stmts.unshift(receivables);
    editIndex = 1;
    if (shares) stmts.push(shares);
  }

  if (transferScAction.mode === "update") {
    stmts.push(
      {
        sql: `UPDATE money_savings_contributions
            SET goal_id = ?, amount_minor = ?, month = ?, account_id = ?
            WHERE id = ?`,
        args: [
          transferScAction.goalId,
          transferScAction.signedMinor,
          budgetMonth,
          transferScAction.accId,
          transferScAction.scId,
        ],
      },
      {
        sql: "UPDATE money_domain_receipts SET target_id = ?, amount_minor = ? WHERE tx_id = ? AND operation = 'savings_transfer' AND detail_id = ?",
        args: [transferScAction.goalId, transferScAction.signedMinor, id, transferScAction.scId],
      },
    );
  } else if (transferScAction.mode === "insert") {
    stmts.push(
      {
        sql: `INSERT INTO money_savings_contributions (id, goal_id, month, amount_minor, kind, tx_id, account_id, note, created_at)
            VALUES (?, ?, ?, ?, 'transfer', ?, ?, ?, ?)`,
        args: [
          transferScAction.scId,
          transferScAction.goalId,
          budgetMonth,
          transferScAction.signedMinor,
          id,
          transferScAction.accId,
          transferScAction.note,
          at,
        ],
      },
      receipt(id, "savings_transfer", transferScAction.goalId, transferScAction.signedMinor, transferScAction.scId),
    );
  } else if (transferScAction.mode === "delete") {
    stmts.push(
      {
        sql: "UPDATE money_savings_contributions SET deleted_at = ? WHERE id = ? AND tx_id = ? AND deleted_at IS NULL",
        args: [at, transferScAction.scId, id],
      },
      {
        sql: "DELETE FROM money_domain_receipts WHERE tx_id = ? AND operation = 'savings_transfer' AND detail_id = ?",
        args: [id, transferScAction.scId],
      },
    );
  }

  stmts.push({
    sql: "INSERT INTO money_audit_log (entity_type, entity_id, actor, action, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [
      "transaction",
      id,
      actor,
      "edit",
      `Updated ${id} (${formatMinor(amountMinor, settings.money?.currency || "BDT")}, ${accountId ? (nameMap.get(accountId) ?? accountId) : "Unassigned"})`.slice(
        0,
        300,
      ),
      at,
    ],
  });

  const guard: Stmt = {
    sql: `EXISTS (SELECT 1 FROM money_transactions WHERE id = ? AND deleted_at IS NULL AND revision = ?
                 ${unassignedOnly ? "AND account_id IS NULL AND EXISTS (SELECT 1 FROM money_accounts WHERE id = ? AND archived = 0)" : ""})`,
    args: [id, num(existing.revision), ...(unassignedOnly ? [accountId] : [])],
  };
  let txResults: Row[][];
  try {
    txResults = await ws.tx(stmts, guard);
  } catch (err) {
    if (err instanceof DbError && err.guard) {
      throw new HttpError(409, "conflict", `Transaction ${id} changed or was deleted. Reload and retry.`);
    }
    throw err;
  }
  const row = txResults[editIndex]?.[0];
  return txView(row ?? {}, nameMap);
}

/** Assign unassigned rows in one batch; transfers use their own guarded savings synchronization. */
export async function assignTransactionAccounts(
  ws: Db,
  settings: Settings,
  assignments: unknown,
  actor = "web",
): Promise<{ updated: MoneyTransactionView[]; errors: { id: string; error: string }[] }> {
  if (!Array.isArray(assignments) || assignments.length === 0) {
    throw new HttpError(422, "invalid", "assignments must be a non-empty list of { id, account }.");
  }
  if (assignments.length > 50) {
    throw new HttpError(422, "invalid", "At most 50 assignments per request.");
  }

  const parsed: { id: string; account: string }[] = [];
  for (const raw of assignments) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(422, "invalid", "Each assignment must be an object with string id and account.");
    }
    const rec = raw as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim() || typeof rec.account !== "string" || !rec.account.trim()) {
      throw new HttpError(422, "invalid", "Each assignment requires non-empty string id and account.");
    }
    parsed.push({ id: rec.id.trim(), account: rec.account.trim() });
  }

  const accounts = await listAccounts(ws, { includeArchived: true });
  const nameMap = new Map(accounts.map((a) => [a.id, a.name]));
  const uniqueIds = [...new Set(parsed.map((p) => p.id))];
  const placeholders = uniqueIds.map(() => "?").join(", ");
  const existingRows = await ws.all(
    `SELECT t.*, EXISTS (SELECT 1 FROM money_domain_receipts r
       WHERE r.tx_id = t.id AND r.operation = 'split_root' AND r.target_id = t.split_group_id) AS certified_split_root
       FROM money_transactions t WHERE t.id IN (${placeholders}) AND t.deleted_at IS NULL`,
    uniqueIds,
  );
  const rowById = new Map(existingRows.map((r) => [str(r.id), r]));

  const errors: { id: string; error: string }[] = [];
  const validUpdates: { id: string; row: Row; accId: string }[] = [];
  const complexTransfers: { id: string; account: string; revision: number }[] = [];
  const queued = new Set<string>();

  for (const item of parsed) {
    const existing = rowById.get(item.id);
    if (!existing) {
      errors.push({ id: item.id, error: `Transaction ${item.id} was not found.` });
      continue;
    }
    if (existing.account_id !== null || queued.has(item.id)) {
      errors.push({ id: item.id, error: `Transaction ${item.id} is already assigned or repeated.` });
      continue;
    }
    const acc = resolveAccountFromList(accounts, item.account);
    if (!acc) {
      const arch = resolveAccountFromList(accounts, item.account, { allowArchived: true });
      errors.push({
        id: item.id,
        error: arch?.archived ? `Account '${arch.name}' is archived.` : `Account '${item.account}' was not found.`,
      });
      continue;
    }
    if (existing.split_group_id && !existing.iou_id && !num(existing.certified_split_root)) {
      errors.push({ id: item.id, error: unverifiedEffect(item.id).message });
      continue;
    }
    queued.add(item.id);
    if (str(existing.kind) === "transfer") {
      complexTransfers.push({ id: item.id, account: acc.id, revision: num(existing.revision) });
    } else {
      validUpdates.push({ id: item.id, row: existing, accId: acc.id });
    }
  }

  const updated: MoneyTransactionView[] = [];
  const cur = settings.money?.currency || "BDT";
  if (validUpdates.length > 0) {
    const at = now();
    const stmts: Stmt[] = [];
    const writes = new Map<string, number>();
    for (const u of validUpdates) {
      const guard = {
        sql: `id = ? AND deleted_at IS NULL AND account_id IS NULL AND revision = ?
              AND EXISTS (SELECT 1 FROM money_accounts WHERE id = ? AND archived = 0)`,
        args: [u.id, num(u.row.revision), u.accId],
      };
      const split = u.row.split_group_id ? assignSplitShares(u.row, u.accId, at, true, guard) : null;
      if (split) stmts.push(split.receivables);
      writes.set(u.id, stmts.length);
      // Keep the update, conditional audit and optional propagation adjacent:
      // each changes() reads the previous statement on this same transaction.
      stmts.push(
        {
          sql: `UPDATE money_transactions SET account_id = ?, revision = revision + 1, updated_at = ?
                WHERE ${guard.sql} RETURNING *`,
          args: [u.accId, at, ...guard.args],
        },
        moneyAuditStatement(
          "transaction",
          u.id,
          actor,
          "edit",
          `Assigned ${u.id} (${formatMinor(num(u.row.amount_minor), cur)}, ${nameMap.get(u.accId) ?? u.accId})`,
          at,
          true,
        ),
      );
      if (split?.shares) stmts.push(split.shares);
    }
    const results = await ws.tx(stmts);
    for (const [id, index] of writes) {
      const row = results[index]?.[0];
      if (row) updated.push(txView(row, nameMap));
      else errors.push({ id, error: `Transaction ${id} or account changed. Reload and retry.` });
    }
  }

  for (const t of complexTransfers) {
    try {
      const tx = await editTransaction(ws, settings, t.id, { account: t.account, revision: t.revision }, actor, true);
      updated.push(tx);
    } catch (err) {
      errors.push({ id: t.id, error: err instanceof Error ? err.message : "Failed to assign account." });
    }
  }

  return { updated, errors };
}

function paymentSchedule(bill: Row, tx: Row, prior: Row | undefined) {
  if (bill.schedule_head !== `${bill.revision}:${tx.id}` || typeof tx.schedule_before !== "string") return null;
  try {
    const before = JSON.parse(tx.schedule_before);
    if (
      before?.tx !== tx.id ||
      before.bill !== bill.id ||
      before.created !== bill.created_at ||
      !Number.isSafeInteger(before.revision) ||
      before.revision < 1 ||
      before.revision >= num(bill.revision) ||
      typeof before.hard !== "string" ||
      !isValidIsoDate(before.hard) ||
      !(
        before.soft === null ||
        (typeof before.soft === "string" && isValidIsoDate(before.soft) && before.soft <= before.hard)
      )
    )
      return null;
    // A nonlatest deletion leaves a gap. Restore this payment's preimage, but
    // never let a still older payment jump across that missing occurrence.
    const previous = prior && before.head === `${before.revision}:${prior.id}` ? str(prior.id) : "invalidated";
    return { hard: before.hard as string, soft: before.soft as string | null, previous };
  } catch {
    return null; // An unreadable hint is not evidence for a schedule change.
  }
}

/** Clean atomic Undo: soft-deletes a transaction and reverses linked savings, planned expenses, bills, IOUs, and split siblings. */
export async function deleteTransaction(
  ws: Db,
  id: string,
  actor = "web",
): Promise<{ deleted: MoneyTransactionView; reversed: string[] }> {
  const existing = await ws.one("SELECT * FROM money_transactions WHERE id = ? AND deleted_at IS NULL", [id]);
  if (!existing) throw new HttpError(404, "not_found", `Transaction ${id} was not found.`);
  const accounts = await listAccounts(ws, { includeArchived: true });
  const nameMap = new Map(accounts.map((a) => [a.id, a.name]));
  const at = now();
  const reversed: string[] = [];
  const stmts: Stmt[] = [];

  // Pre-validate IOU / split safety BEFORE committing any mutation (and re-verify atomically in ws.tx guard)
  const effects = await transactionEffects(ws, existing);
  const iouId = str(existing.iou_id);
  const splitGroupId = effects.split ? str(effects.split.target_id) : null;
  const peId = effects.plan ? str(effects.plan.target_id) : null;
  const billId = effects.bill ? str(effects.bill.target_id) : null;
  const originIds: string[] = [];

  if (effects.iou) {
    const iou = await ws.one("SELECT * FROM money_ious WHERE id = ?", [iouId]);
    if (!iou) throw unverifiedEffect(id);
    const isOrigin = effects.iou.operation !== "iou_repayment";
    if (isOrigin !== (str(iou.source_tx_id) === id)) throw unverifiedEffect(id);
    if (effects.split?.operation === "split_share") {
      throw new HttpError(409, "split_share", "Cannot delete a single share. Undo the original split instead.");
    }
    if (isOrigin) {
      originIds.push(iouId);
      stmts.push({
        sql: "UPDATE money_ious SET remaining_minor = 0, status = 'forgiven', revision = revision + 1, updated_at = ? WHERE id = ?",
        args: [at, iouId],
      });
      reversed.push(`IOU ${iouId} cancelled`);
    } else {
      const txAmt = num(effects.iou.amount_minor);
      // Forgiveness may have committed since the pre-read. Reverse cash without reopening a written-off IOU.
      stmts.push({
        sql: `UPDATE money_ious
              SET remaining_minor = CASE WHEN status = 'forgiven' THEN 0 ELSE MIN(principal_minor, remaining_minor + ?) END,
                  status = CASE WHEN status = 'forgiven' THEN 'forgiven'
                                WHEN remaining_minor + ? >= principal_minor THEN 'open' ELSE 'partial' END,
                  revision = revision + 1, updated_at = ?
              WHERE id = ?`,
        args: [txAmt, txAmt, at, iouId],
      });
      reversed.push(`IOU ${iouId} repayment reversed`);
    }
  }

  if (splitGroupId && effects.split?.operation === "split_root") {
    // A group label is not a membership list: only shares created with the root can be undone.
    const siblings = await ws.all(
      `SELECT r.tx_id, r.detail_id, t.split_group_id, t.iou_id, i.source_tx_id
       FROM money_domain_receipts r JOIN money_transactions t ON t.id = r.tx_id
       LEFT JOIN money_ious i ON i.id = r.detail_id
       WHERE r.operation = 'split_share' AND r.target_id = ? AND t.deleted_at IS NULL`,
      [splitGroupId],
    );
    // A missing share receipt must not silently leave a real IOU origin behind.
    const linked = await ws.one(
      `SELECT count(*) AS n FROM money_transactions t JOIN money_ious i ON i.id = t.iou_id AND i.source_tx_id = t.id
       WHERE t.split_group_id = ? AND t.deleted_at IS NULL`,
      [splitGroupId],
    );
    if (!siblings.length || num(linked?.n) !== siblings.length) throw unverifiedEffect(id);
    for (const sib of siblings) {
      const sibId = str(sib.tx_id);
      const sibIouId = str(sib.detail_id);
      if (sib.split_group_id !== splitGroupId || sib.iou_id !== sibIouId || sib.source_tx_id !== sibId) {
        throw unverifiedEffect(sibId);
      }
      originIds.push(sibIouId);
      stmts.push(
        {
          sql: "UPDATE money_transactions SET deleted_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
          args: [at, at, sibId],
        },
        {
          sql: "UPDATE money_ious SET remaining_minor = 0, status = 'forgiven', revision = revision + 1, updated_at = ? WHERE id = ?",
          args: [at, sibIouId],
        },
      );
    }
    reversed.push(`${siblings.length} split receivables`);
  }

  if (effects.savings) {
    stmts.push({
      sql: "UPDATE money_savings_contributions SET deleted_at = ? WHERE id = ? AND tx_id = ? AND deleted_at IS NULL",
      args: [at, str(effects.savings.id), id],
    });
    reversed.push("savings contribution (1)");
  }

  if (peId && effects.plan) {
    const pe = await ws.one("SELECT id FROM money_planned_expenses WHERE id = ?", [peId]);
    if (!pe) throw unverifiedEffect(id);
    const txAmt = num(effects.plan.amount_minor);
    stmts.push({
      sql: `UPDATE money_planned_expenses
              SET paid_minor = MAX(0, paid_minor - ?),
                  actual_minor = CASE WHEN MAX(0, paid_minor - ?) = 0 THEN NULL ELSE MAX(0, paid_minor - ?) END,
                  status = CASE WHEN status = 'cancelled' THEN 'cancelled'
                                WHEN paid_minor <= ? THEN 'planned'
                                WHEN paid_minor - ? >= estimated_minor OR EXISTS (
                                  SELECT 1 FROM money_domain_receipts r
                                  JOIN money_transactions t ON t.id = r.tx_id
                                  JOIN money_meta m ON m.key = 'plan-short-final:' || r.tx_id
                                  WHERE r.operation = 'plan_payment' AND r.target_id = money_planned_expenses.id
                                    AND t.posting_scope = r.operation AND t.planned_expense_id = r.target_id
                                    AND t.deleted_at IS NULL AND t.amount_minor = r.amount_minor
                                    AND r.detail_id IS NULL AND m.value = r.target_id
                                ) THEN 'paid'
                                ELSE 'partial' END,
                  revision = revision + 1, updated_at = ?
              WHERE id = ?`,
      args: [txAmt, txAmt, txAmt, txAmt, txAmt, at, peId],
    });
    reversed.push(`planned expense ${peId}`);
  }

  const guardClauses = [
    "EXISTS (SELECT 1 FROM money_transactions WHERE id = ? AND deleted_at IS NULL AND revision = ?)",
  ];
  const guardArgs: (string | number | null)[] = [id, num(existing.revision)];
  if (billId) {
    const [bill, latestBillTxs] = await ws.many([
      {
        sql: `SELECT *, (SELECT value FROM money_meta WHERE key = 'bill-head:' || id) AS schedule_head
              FROM money_bills WHERE id = ?`,
        args: [billId],
      },
      {
        sql: `SELECT t.id, r.amount_minor, m.value AS estimate_before, s.value AS schedule_before
              FROM money_transactions t LEFT JOIN money_domain_receipts r
              ON r.tx_id = t.id AND r.operation = 'bill_payment' AND r.target_id = t.bill_id
              LEFT JOIN money_meta m ON m.key = 'bill-estimate:' || t.id
              LEFT JOIN money_meta s ON s.key = 'bill-schedule:' || t.id
              WHERE t.bill_id = ? AND t.deleted_at IS NULL ORDER BY t.created_at DESC, t.rowid DESC LIMIT 3`,
        args: [billId],
      },
    ]);
    const bRow = bill?.[0];
    // Do not derive cached payment amounts or schedule decisions from uncertified history.
    if (!bRow || latestBillTxs?.some((tx) => tx.amount_minor === null)) throw unverifiedEffect(id);
    // Ties use insertion order: textual IDs sort incorrectly across TX-9999 → TX-10000.
    // A prior payment can be undone without bumping the bill revision. Pin the entire
    // ordered window used below, not just the bill or the transaction being deleted.
    guardClauses.push(
      "EXISTS (SELECT 1 FROM money_bills WHERE id = ? AND revision = ? AND created_at = ? AND next_due_date = ?)",
      `(SELECT json_group_array(id) FROM (
          SELECT id FROM money_transactions WHERE bill_id = ? AND deleted_at IS NULL
          ORDER BY created_at DESC, rowid DESC LIMIT 3
        )) = ?`,
    );
    guardArgs.push(
      billId,
      num(bRow.revision),
      str(bRow.created_at),
      str(bRow.next_due_date),
      billId,
      JSON.stringify((latestBillTxs ?? []).map((tx) => str(tx.id))),
    );
    const priorTx = latestBillTxs?.[1];
    const prevPriorTx = latestBillTxs?.[2];
    const billStatus = str(bRow.status);
    const latest = latestBillTxs?.[0];
    if (latest && str(latest.id) === id) {
      const schedule = paymentSchedule(bRow, latest, priorTx);
      guardClauses.push(
        "(SELECT value FROM money_meta WHERE key = ?) IS ?",
        "(SELECT value FROM money_meta WHERE key = ?) IS ?",
      );
      guardArgs.push(
        `bill-head:${billId}`,
        bRow.schedule_head ?? null,
        `bill-schedule:${id}`,
        latest.schedule_before ?? null,
      );
      const priorAmt = priorTx ? num(priorTx.amount_minor) : null;
      const prevPriorAmt = prevPriorTx ? num(prevPriorTx.amount_minor) : null;
      // An earlier payment amount is not proof of the previous estimate. Preserve
      // the current value for legacy payments and superseding manual decisions.
      const expected = num(bRow.expected_amount_minor);
      const previous = Number(latest.estimate_before);
      const nextExpected =
        bRow.amount_kind === "variable" &&
        expected === num(latest.amount_minor) &&
        String(previous) === latest.estimate_before &&
        Number.isSafeInteger(previous) &&
        previous >= 0
          ? previous
          : expected;
      if (billStatus !== "active" && billStatus !== "trial") {
        // Pausing or cancelling a bill freezes its schedule, not the estimate it had before payment.
        if (nextExpected !== expected) {
          stmts.push({
            sql: "UPDATE money_bills SET expected_amount_minor = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
            args: [nextExpected, at, billId],
          });
          reversed.push(`bill ${billId} estimate restored`);
        }
      } else if (schedule) {
        const { hard: prevDue, soft: prevSoft, previous } = schedule;
        stmts.push({
          sql: "UPDATE money_meta SET value = ? WHERE key = ?",
          args: [`${num(bRow.revision) + 1}:${previous}`, `bill-head:${billId}`],
        });
        stmts.push({
          sql: `UPDATE money_bills
                SET next_due_date = ?, next_soft_due_date = ?, last_paid_amount_minor = ?, prev_paid_amount_minor = ?,
                    expected_amount_minor = ?, revision = revision + 1, updated_at = ?
                WHERE id = ?`,
          args: [prevDue, prevSoft, priorAmt, prevPriorAmt, nextExpected, at, billId],
        });
        reversed.push(`bill ${billId} due date restored to ${prevDue}`);
      } else {
        // Bill was skipped or edited after this payment; restore last_paid/expected without corrupting manual schedule
        stmts.push({
          sql: `UPDATE money_bills
                SET last_paid_amount_minor = ?, prev_paid_amount_minor = ?, expected_amount_minor = ?,
                    revision = revision + 1, updated_at = ?
                WHERE id = ?`,
          args: [priorAmt, prevPriorAmt, nextExpected, at, billId],
        });
        reversed.push(`bill ${billId} payment metadata restored`);
      }
    }
  }

  // Primary soft-delete + all reversals + audit log in ONE atomic guarded transaction
  const auditSummary = `Deleted ${id}${reversed.length ? ` (reversed: ${reversed.join(", ")})` : ""}`.slice(0, 300);
  if (originIds.length > 0) {
    const ph = originIds.map(() => "?").join(", ");
    // Forgiveness zeroes the balance even when some cash has already changed hands.
    // Recheck live receipts under the write lock; a deleted repayment no longer counts.
    const noPayments = `NOT EXISTS (
      SELECT 1 FROM money_domain_receipts r JOIN money_transactions t ON t.id = r.tx_id
      WHERE r.operation = 'iou_repayment' AND r.target_id IN (${ph}) AND t.deleted_at IS NULL)`;
    // A second live ledger link without a repayment receipt is ambiguous, not proof of payment.
    const proof = splitGroupId
      ? "r.operation = 'split_share' AND r.detail_id = i.id AND r.target_id = t.split_group_id AND t.split_group_id = ?"
      : "r.operation = 'iou_origin' AND r.target_id = i.id AND t.id = ?";
    const verified = `(SELECT count(*) FROM money_ious i
      JOIN money_transactions t ON t.id = i.source_tx_id AND t.iou_id = i.id AND t.deleted_at IS NULL
      JOIN money_domain_receipts r ON r.tx_id = t.id
      WHERE i.id IN (${ph}) AND ${proof}
      AND ((i.status = 'open' AND i.remaining_minor = i.principal_minor)
        OR (i.status = 'forgiven' AND i.remaining_minor = 0))) = ?
      AND NOT EXISTS (SELECT 1 FROM money_transactions t JOIN money_ious i ON i.id = t.iou_id
        WHERE t.iou_id IN (${ph}) AND t.id != i.source_tx_id AND t.deleted_at IS NULL)`;
    const args = [...originIds, ...originIds, splitGroupId ?? id, originIds.length, ...originIds];
    const check = await ws.one(`SELECT ${noPayments} AS unpaid, ${verified} AS verified`, args);
    if (!num(check?.unpaid)) {
      throw new HttpError(409, "has_settlements", `Cannot delete ${id}. Undo the linked IOU repayment(s) first.`);
    }
    if (!num(check?.verified)) throw unverifiedEffect(id);
    guardClauses.push(noPayments, verified);
    guardArgs.push(...args);
  }
  const guard: Stmt = { sql: guardClauses.join(" AND "), args: guardArgs };

  let txResults: Row[][];
  try {
    txResults = await ws.tx(
      [
        {
          sql: "UPDATE money_transactions SET deleted_at = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND deleted_at IS NULL RETURNING *",
          args: [at, at, id],
        },
        ...stmts,
        {
          sql: "INSERT INTO money_audit_log (entity_type, entity_id, actor, action, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          args: ["transaction", id, actor, "delete", auditSummary, at],
        },
      ],
      guard,
    );
  } catch (err) {
    if (err instanceof DbError && err.guard) {
      const stillAlive = await ws.one("SELECT revision FROM money_transactions WHERE id = ? AND deleted_at IS NULL", [
        id,
      ]);
      if (!stillAlive) throw new HttpError(404, "not_found", `Transaction ${id} was already deleted.`);
      if (num(stillAlive.revision) !== num(existing.revision)) {
        throw new HttpError(409, "conflict", `Transaction ${id} changed. Reload before undoing it.`);
      }
      if (billId) {
        throw new HttpError(409, "bill_changed", "The bill or its payment history changed. Reload before undoing it.");
      }
      throw new HttpError(
        409,
        "has_settlements",
        `Cannot delete ${id} because a linked IOU received a settlement. Undo the repayment first.`,
      );
    }
    throw err;
  }

  const after = txResults[0]?.[0];
  return { deleted: txView(after ?? existing, nameMap), reversed };
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, "\\$&");
}

export type SearchTransactionsInput = {
  q?: string | undefined;
  kind?: string | undefined;
  account?: string | undefined;
  category?: string | undefined;
  tag?: string | undefined;
  month?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  unassigned_only?: boolean | undefined;
  limit?: number | undefined;
};

export async function searchTransactions(
  ws: Db,
  opts?: SearchTransactionsInput,
): Promise<{ transactions: MoneyTransactionView[]; total_minor: number; count: number }> {
  const rawLimit = typeof opts?.limit === "number" && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 100;
  const limit = Math.min(Math.max(rawLimit, 1), 2000);
  const { value } = await transactionPages(ws, opts, limit).next();
  const transactions = value ?? [];
  const total_minor = transactions.reduce((sum, t) => sum + t.amount_minor, 0);
  return { transactions, total_minor, count: transactions.length };
}

async function* transactionPages(
  ws: Db,
  opts: SearchTransactionsInput | undefined,
  listLimit?: number,
): AsyncGenerator<MoneyTransactionView[], void> {
  const accounts = await listAccounts(ws, { includeArchived: true });
  const nameMap = new Map(accounts.map((a) => [a.id, a.name]));

  const where: string[] = ["deleted_at IS NULL"];
  const args: (string | number)[] = [];

  if (opts?.kind && (MONEY_TX_KINDS as readonly string[]).includes(opts.kind)) {
    where.push("kind = ?");
    args.push(opts.kind);
  }
  if (opts?.unassigned_only) {
    where.push("account_id IS NULL");
  } else if (opts?.account) {
    const acc = resolveAccountFromList(accounts, opts.account, { allowArchived: true });
    if (!acc) return;
    where.push("(account_id = ? OR to_account_id = ?)");
    args.push(acc.id, acc.id);
  }
  if (opts?.category) {
    where.push("LOWER(category) = LOWER(?)");
    args.push(opts.category.trim());
  }
  if (opts?.month && isValidYearMonth(opts.month)) {
    where.push("budget_month = ?");
    args.push(opts.month);
  }
  if (opts?.since && isValidIsoDate(opts.since)) {
    where.push("occurred_on >= ?");
    args.push(opts.since);
  }
  if (opts?.until && isValidIsoDate(opts.until)) {
    where.push("occurred_on <= ?");
    args.push(opts.until);
  }

  const q = (opts?.q ?? "").trim().toLowerCase();
  const tag = (opts?.tag ?? "").trim().toLowerCase().replace(/^#+/, "");

  // Push tag and q predicates into SQL so older matches beyond LIMIT are never dropped
  if (tag) {
    where.push("LOWER(tags_json) LIKE ? ESCAPE '\\'");
    args.push(`%"#${escapeLike(tag)}"%`);
  }
  const qWords = q ? q.split(/\s+/).filter(Boolean).slice(0, 8) : [];
  for (const w of qWords) {
    const pat = `%${escapeLike(w)}%`;
    const matchingAccIds = accounts.filter((a) => a.name.toLowerCase().includes(w)).map((a) => a.id);
    const clauses = [
      "LOWER(id) LIKE ? ESCAPE '\\'",
      "LOWER(merchant) LIKE ? ESCAPE '\\'",
      "LOWER(note) LIKE ? ESCAPE '\\'",
      "LOWER(category) LIKE ? ESCAPE '\\'",
      "LOWER(tags_json) LIKE ? ESCAPE '\\'",
    ];
    args.push(pat, pat, pat, pat, pat);
    if (matchingAccIds.length > 0) {
      const ph = matchingAccIds.map(() => "?").join(", ");
      clauses.push(`account_id IN (${ph})`, `to_account_id IN (${ph})`);
      args.push(...matchingAccIds, ...matchingAccIds);
    }
    where.push(`(${clauses.join(" OR ")})`);
  }

  const sqlLimit = listLimit === undefined ? 500 : q || tag ? Math.min(2000, listLimit * 2) : listLimit;
  let cursor: string[] = [];
  while (true) {
    const seek = cursor.length ? " AND (occurred_on, created_at, id) < (?, ?, ?)" : "";
    const rows = await ws.all(
      `SELECT * FROM money_transactions WHERE ${where.join(" AND ")}${seek}
       ORDER BY occurred_on DESC, created_at DESC, id DESC LIMIT ?`,
      [...args, ...cursor, sqlLimit],
    );
    let txs = rows.map((r) => txView(r, nameMap));
    if (tag) {
      txs = txs.filter((t) => t.tags.some((x) => x.toLowerCase() === `#${tag}`));
    }
    if (qWords.length > 0) {
      txs = txs.filter((t) => {
        const hay =
          `${t.id} ${t.merchant} ${t.note} ${t.category} ${t.account_name} ${t.to_account_name} ${t.tags.join(" ")}`.toLowerCase();
        return qWords.every((w) => hay.includes(w));
      });
    }
    yield txs.slice(0, listLimit);
    // A page can have zero exact matches. Always advance by the last raw SQL row.
    const last = rows.at(-1);
    if (listLimit !== undefined || rows.length < sqlLimit || !last) return;
    cursor = [str(last.occurred_on), str(last.created_at), str(last.id)];
  }
}

/** Sanitizes text cells against Excel/Sheets formula injection while preserving RFC-4180 quoting. */
function csvCell(v: string, isNumeric = false): string {
  const safe = !isNumeric && /^[\s]*[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

async function* csvChunks(
  ws: Db,
  opts?: SearchTransactionsInput,
  cancelled?: () => boolean,
): AsyncGenerator<string, void> {
  const header = [
    "id",
    "occurred_on",
    "budget_month",
    "kind",
    "amount",
    "fee",
    "currency",
    "account",
    "to_account",
    "category",
    "merchant",
    "tags",
    "note",
  ].join(",");
  let prefix = header;
  for await (const transactions of transactionPages(ws, opts)) {
    // return() queues behind a pending next(), which may otherwise scan many sparse pages.
    if (cancelled?.()) return;
    if (!transactions.length) continue;
    const lines = transactions.map((t) =>
      [
        csvCell(t.id),
        csvCell(t.occurred_on),
        csvCell(t.budget_month),
        csvCell(t.kind),
        csvCell((t.amount_minor / 100).toFixed(2), true),
        csvCell((t.fee_minor / 100).toFixed(2), true),
        csvCell(t.currency),
        csvCell(t.account_name),
        csvCell(t.to_account_name),
        csvCell(t.category),
        csvCell(t.merchant),
        csvCell(t.tags.join(" ")),
        csvCell(t.note),
      ].join(","),
    );
    yield `${prefix}\n${lines.join("\n")}`;
    prefix = "";
  }
  if (prefix) yield prefix;
}

export async function exportTransactionsCsv(ws: Db, opts?: SearchTransactionsInput): Promise<string> {
  const chunks = [];
  for await (const chunk of csvChunks(ws, opts)) chunks.push(chunk);
  return chunks.join("");
}

export async function streamTransactionsCsv(
  ws: Db,
  opts?: SearchTransactionsInput,
): Promise<ReadableStream<Uint8Array>> {
  let cancelled = false;
  const chunks = csvChunks(ws, opts, () => cancelled);
  const encoder = new TextEncoder();
  // Fail initial queries before committing HTTP headers. Later errors reject the body.
  const first = await chunks.next();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (!first.done) controller.enqueue(encoder.encode(first.value));
    },
    async pull(controller) {
      const next = await chunks.next();
      if (cancelled) return;
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
    async cancel() {
      cancelled = true;
      await chunks.return();
    },
  });
}

export function advanceDateByCycle(day: string, cycle: string, anchorDay: number): string {
  if (cycle === "weekly") return addCalendarDays(day, 7);
  if (cycle === "quarterly") return clampDateForMonth(addMonths(monthOf(day), 3), anchorDay);
  if (cycle === "yearly") return clampDateForMonth(addMonths(monthOf(day), 12), anchorDay);
  return clampDateForMonth(addMonths(monthOf(day), 1), anchorDay);
}

export { DbError };
