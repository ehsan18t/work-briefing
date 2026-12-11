// Recovery is only for this linked Telegram delivery, not a new message with similar text.
// Terminal markers contain no financial details; ledger operation keys retain receipt identities.
import type { MoneyAccountView, Settings } from "../../shared/types.ts";
import { sha256 } from "./crypto.ts";
import type { Db } from "./db.ts";
import { HttpError } from "./http.ts";
import { listAccounts, todayInTz } from "./money.ts";
import { checkBatch, TELEGRAM_LOG_LIMIT } from "./money_batch.ts";
import { moneyDb } from "./money_currency.ts";
import { projectTransaction } from "./money_input.ts";
import { applySlotContext, slotContext } from "./money_posting_context.ts";

export const CAPTURE_TTL_MS = 24 * 60 * 60 * 1000;
const KEY_PREFIX = "telegram-log:v1:";
const MAX_PENDING = 32;
const MAX_BYTES = 32_768;
type Pending = { items: unknown[]; refused: Record<string, string>; smart: boolean; currency: string; expires: number };
export type Capture =
  | "sent"
  | "expired"
  | Pending
  | { expires: number; receipt: { html: string; buttons: { text: string; callback_data?: string; url?: string }[][] } };

export async function captureKey(owner: string, chat: string, update: unknown, message: unknown) {
  if (typeof update !== "number" || !Number.isSafeInteger(update) || update < 0) return null;
  return KEY_PREFIX + (await sha256(JSON.stringify([owner, chat, update, message ?? null])));
}

function normalizedItems(raw: unknown[], settings: Settings, accounts: MoneyAccountView[]) {
  const refused: Record<string, string> = {};
  const today = todayInTz(settings.user.timezone || "UTC");
  const items = raw.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const input = projectTransaction(item);
    delete input.op_id; // only a verified Telegram identity can supply an operation key
    // Never persist unknown nested model output. A malformed entry remains an indexed rejection.
    for (const [name, value] of Object.entries(input)) {
      if (name === "tags" && Array.isArray(value) && value.every((t) => typeof t === "string")) continue;
      if (
        name === "split_with" &&
        input.split_with?.every((s) =>
          Object.values(s).every((v) => v === null || ["string", "number", "boolean"].includes(typeof v)),
        )
      )
        continue;
      if (value !== null && typeof value === "object") return null;
    }
    const slot = slotContext(input, settings, accounts, today);
    if ("refusal" in slot) {
      refused[i] = slot.refusal;
      return null;
    }
    return applySlotContext(input, slot);
  });
  return { items, refused };
}

export async function readCapture(ws: Db, key: string): Promise<Capture | null> {
  const row = await ws.one("SELECT value FROM money_meta WHERE key = ?", [key]).catch((err: unknown) => {
    if (err instanceof Error && /no such table: (?:main\.)?money_meta\b/i.test(err.message)) return undefined;
    throw err;
  });
  if (!row) return null;
  if (row.value === "sent" || row.value === "expired") return row.value;
  const pending = JSON.parse(String(row.value)) as Exclude<Capture, string>;
  if (pending.expires <= Date.now()) {
    await ws.run("UPDATE money_meta SET value = 'expired' WHERE key = ? AND value = ?", [key, row.value ?? null]);
    return "expired";
  }
  return pending;
}

export async function saveCapture(
  ws: Db,
  key: string,
  raw: unknown,
  smart: boolean,
  settings: Settings,
): Promise<Capture> {
  checkBatch(raw, TELEGRAM_LOG_LIMIT);
  const capture: Pending = {
    ...normalizedItems(raw, settings, await listAccounts(moneyDb(ws, settings, true), { includeArchived: true })),
    smart,
    currency: settings.money.currency,
    expires: Date.now() + CAPTURE_TTL_MS,
  };
  const value = JSON.stringify(capture);
  if (new TextEncoder().encode(value).length > MAX_BYTES) {
    throw new HttpError(
      422,
      "invalid",
      `None of the ${capture.items.length} items were posted: the transaction details are too large for one capture.`,
    );
  }
  // A bounded workspace queue, not a general message store. A pending row must exist *before* posting.
  // An expired slot becomes a tombstone: an old verified delivery must never become a new instruction.
  await ws.tx([
    {
      sql: `UPDATE money_meta SET value = 'expired' WHERE key GLOB 'telegram-log:v1:*' AND value GLOB '{*' AND json_extract(value, '$.expires') <= ?`,
      args: [Date.now()],
    },
    {
      sql: `INSERT OR IGNORE INTO money_meta(key, value) SELECT ?, ? WHERE
              (SELECT count(*) FROM money_meta WHERE key GLOB 'telegram-log:v1:*' AND value GLOB '{*') < ?`,
      args: [key, value, MAX_PENDING],
    },
  ]);
  const stored = await readCapture(ws, key);
  if (!stored)
    throw new HttpError(
      503,
      "capture_full",
      "Too many Money captures are awaiting confirmation. Nothing was posted by this request; check your ledger before starting another.",
    );
  return stored;
}

export function markCaptureSent(ws: Db, key: string) {
  return ws.run("UPDATE money_meta SET value = 'sent' WHERE key = ? AND value GLOB '{*'", [key]);
}
