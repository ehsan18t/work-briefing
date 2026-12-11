// One base currency per workspace. No stored amount or old target is converted or relabelled.
import { Db, type Row, type Stmt } from "./db.ts";
import { HttpError } from "./http.ts";
import type { Settings } from "./settings.ts";

const errors: Record<string, string> = {
  money_currency_locked:
    "The base currency can't change while this workspace has Money records or a saved savings target. Keep the original currency to save your other settings. No amounts were converted.",
  money_currency_changed:
    "The saved Money currency no longer matches this request. Reload Money, check the currency and amount, and try again.",
  money_currency_unverified:
    "Money can't verify one base currency for these records. Review the original amounts and currencies in a workspace backup before using totals or making changes. No conversion was made.",
  money_currency_target_unverified:
    "A historical monthly savings target has no recorded currency. Review its original amount in a workspace backup; Money can't safely use or overwrite it.",
};

export function currencyError(err: unknown): never {
  // Hrana may prefix the SQLite trigger message with a provider-specific error code.
  if (
    err instanceof Error &&
    /no such (table: (?:main\.)?money_currency_(settings|status|fence)|column: money_unit)\b/i.test(err.message)
  ) {
    throw new HttpError(
      503,
      "money_migration_required",
      "This workspace needs the Money currency migration (0014). Ask the administrator to apply it before saving or using Money.",
    );
  }
  const code = err instanceof Error ? err.message.match(/\b(money_currency_\w+)\b/)?.[1] : undefined;
  if (code && Object.hasOwn(errors, code)) throw new HttpError(422, code, errors[code] as string);
  throw err;
}

function refused(code: string): never {
  throw new HttpError(422, code, errors[code] as string);
}

export function validMoneySettings(loaded: { invalid?: string }): void {
  if (loaded.invalid) refused("money_currency_unverified");
}

export function checkTargetUnits(rows: readonly Row[], settings: Settings): void {
  if (rows.some((row) => row.currency == null)) refused("money_currency_target_unverified");
  if (rows.some((row) => String(row.currency).toUpperCase() !== settings.money.currency))
    refused("money_currency_unverified");
}

/**
 * Scope a real Money operation to the unit seen by its caller. A single ingress check is
 * not enough: settings and the first account/target can both change before the next SQL
 * round trip. Every write batch checks the saved unit inside its own transaction. Read
 * projections and their unit check share a read snapshot, without a writer lock or extra trip.
 */
class MoneyDb extends Db {
  private readonly base: Db;
  private readonly unit: string;
  private verifyHistory = true;
  private readonly requireTargets: boolean;
  constructor(base: Db, unit: string, requireTargets: boolean) {
    super("", "");
    this.base = base;
    this.unit = unit;
    this.requireTargets = requireTargets;
  }

  override async many(stmts: readonly Stmt[]): Promise<Row[][]> {
    if (!stmts.every((s) => /^\s*SELECT\b/i.test(s.sql))) return this.tx(stmts);
    const results = await this.base
      .tx(
        [
          ...stmts,
          {
            sql: this.verifyHistory
              ? "SELECT * FROM money_currency_status"
              : "SELECT currency FROM money_currency_settings",
          },
        ],
        undefined,
        "read",
      )
      .catch(currencyError);
    const status = results.pop()?.[0];
    if (status?.currency == null) refused("money_currency_unverified");
    if (status.currency !== this.unit) refused("money_currency_changed");
    if (status.inconsistent) refused("money_currency_unverified");
    if (this.requireTargets && status.unknown_targets) refused("money_currency_target_unverified");
    this.verifyHistory = false;
    return results;
  }

  override async tx(stmts: readonly Stmt[], guard?: Stmt): Promise<Row[][]> {
    try {
      const results = await this.base.tx(
        [
          {
            sql: "INSERT INTO money_currency_fence(expected, inspect, require_targets) VALUES (?, ?, ?)",
            args: [this.unit, Number(this.verifyHistory), Number(this.verifyHistory && this.requireTargets)],
          },
          ...stmts,
        ],
        guard,
      );
      this.verifyHistory = false;
      return results.slice(1);
    } catch (err) {
      currencyError(err);
    }
  }
}

export function moneyDb(ws: Db, settings: Settings, writes = false): Db {
  return ws instanceof MoneyDb ? ws : new MoneyDb(ws, settings.money.currency, writes);
}

// Used only in the transaction that actually publishes an optional amount-bearing link.
export function linkedPlanUnit(currency: string): Stmt {
  return { sql: "INSERT OR IGNORE INTO money_meta(key, value) VALUES ('currency:linked-plan', ?)", args: [currency] };
}
