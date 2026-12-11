// Per-member receipts are the actual ledger rows. Their unique operation key and the financial
// effects commit together. A retry must send the same ordered request, not a newly parsed list.
import type { MoneyAccountView, Settings } from "../../shared/types.ts";
import { sha256 } from "./crypto.ts";
import type { Db } from "./db.ts";
import { HttpError } from "./http.ts";
import { listAccounts, logTransaction, todayInTz } from "./money.ts";
import { postingKey, projectTransaction } from "./money_input.ts";
import { applySlotContext, type SlotContext, slotContext } from "./money_posting_context.ts";

export const MCP_LOG_LIMIT = 15;
export const TELEGRAM_LOG_LIMIT = 10;
type Posting = Awaited<ReturnType<typeof logTransaction>>;
type Member =
  | ({ position: number; status: "posted"; op_id: string } & Posting)
  | { position: number; status: "rejected" | "unknown" | "not_attempted"; message: string; op_id?: string };

export function checkBatch(items: unknown, limit: number): asserts items is unknown[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw new HttpError(422, "invalid", "items must be a non-empty array of transaction objects. Nothing was posted.");
  }
  if (items.length > limit) {
    throw new HttpError(
      422,
      "invalid",
      `None of the ${items.length} items were posted: the limit is ${limit} per batch.`,
      {
        requested: items.length,
        posted: 0,
        limit,
      },
    );
  }
}

export async function postLedgerBatch(
  ws: Db,
  settings: Settings,
  items: unknown,
  actor: "mcp" | "telegram",
  outerKey?: unknown,
  fixedAccounts?: { refused: Record<string, string> },
) {
  checkBatch(items, actor === "mcp" ? MCP_LOG_LIMIT : TELEGRAM_LOG_LIMIT);
  const supplied = postingKey(outerKey);
  const batchId = supplied ?? crypto.randomUUID();
  const prefix = `log-batch:${await sha256(JSON.stringify([actor, batchId]))}:`;
  const seenKeys = new Set<string>();
  const inputs = items.map((raw, i) => {
    // Telegram operation keys come from the delivery, never from model-generated output.
    const refused = fixedAccounts?.refused[i];
    if (refused) return { message: refused };
    let input: ReturnType<typeof projectTransaction>;
    try {
      input = projectTransaction(raw);
      input.op_id = (actor === "mcp" && postingKey(input.op_id)) || prefix + (i + 1);
    } catch (err) {
      if (err instanceof HttpError) return { message: err.message };
      throw err;
    }
    const op_id = input.op_id as string;
    if (seenKeys.has(op_id)) {
      throw new HttpError(
        422,
        "invalid",
        `Item ${i + 1} repeats an operation key. No items were posted by this call.`,
        {
          requested: items.length,
          posted: 0,
        },
      );
    }
    seenKeys.add(op_id);
    return { input, op_id };
  });

  let accounts: MoneyAccountView[] | undefined;
  type Manifest = { fingerprint: string; currency?: string; slots?: (SlotContext | null)[] };
  let manifest: Manifest | undefined;
  let preparationIssue: string | undefined;
  if (actor === "mcp") {
    try {
      const fingerprint = await sha256(JSON.stringify(inputs));
      const key = `${prefix}manifest`;
      let row = await ws.one("SELECT value FROM money_meta WHERE key = ?", [key]);
      if (!row) {
        const first: Manifest = { fingerprint };
        if (supplied) {
          const originalAccounts = await listAccounts(ws, { includeArchived: true });
          accounts = originalAccounts;
          const today = todayInTz(settings.user.timezone || "UTC");
          first.currency = settings.money.currency;
          first.slots = inputs.map((m) => (m.input ? slotContext(m.input, settings, originalAccounts, today) : null));
        }
        const [, rows] = await ws.tx([
          { sql: "INSERT OR IGNORE INTO money_meta (key, value) VALUES (?, ?)", args: [key, JSON.stringify(first)] },
          { sql: "SELECT value FROM money_meta WHERE key = ?", args: [key] },
        ]);
        row = rows?.[0]; // a concurrent first delivery may have captured different defaults; use the winner
      }
      manifest = JSON.parse(String(row?.value)) as Manifest;
      if (manifest.fingerprint !== fingerprint) {
        throw new HttpError(
          409,
          "batch_changed",
          "This batch key belongs to a different list. No items were posted by this call. Retry the original items in the same order.",
        );
      }
    } catch (err) {
      if (err instanceof HttpError && err.code === "batch_changed") throw err;
      // No ledger write by THIS call. A previous attempt may still have posted.
      preparationIssue =
        err instanceof HttpError
          ? err.message
          : "Could not verify the batch receipt. This attempt posted nothing. Check the ledger or retry the original batch with its key.";
    }
  }

  let interrupted = false;
  const results: Member[] = [];
  const expenseCategories: string[] = [];
  for (const [i, member] of inputs.entries()) {
    const position = i + 1;
    if (member.message !== undefined) {
      results.push({ position, status: "rejected", message: member.message });
      continue;
    }
    const { input, op_id } = member;
    if (preparationIssue) {
      results.push({ position, op_id, status: "not_attempted", message: preparationIssue });
      continue;
    }
    const slot = manifest?.slots?.[i];
    if (slot && "refusal" in slot) {
      results.push({ position, op_id, status: "rejected", message: slot.refusal });
      continue;
    }
    if (slot && manifest?.currency !== settings.money.currency) {
      // A workspace cannot change currency after any ledger posting. If a different
      // unit won before the first post, this intent must remain entirely unposted.
      results.push({
        position,
        op_id,
        status: "not_attempted",
        message: "The original batch currency changed. No new posting was attempted.",
      });
      continue;
    }
    if (interrupted) {
      results.push({
        position,
        op_id,
        status: "not_attempted",
        message: "Not attempted after an interrupted posting.",
      });
      continue;
    }
    try {
      accounts ??= await listAccounts(ws, { includeArchived: true });
      const receipt = await logTransaction(
        ws,
        settings,
        slot ? applySlotContext(input, slot) : input,
        actor,
        accounts,
        !!(fixedAccounts || slot),
      );
      results.push({ position, op_id, status: "posted", ...receipt });
      if (receipt.transaction.kind === "expense") expenseCategories.push(receipt.transaction.category);
    } catch (err) {
      if (err instanceof HttpError && err.code === "posting_context_changed") {
        results.push({ position, op_id, status: "not_attempted", message: err.message });
      } else if (err instanceof HttpError && err.code === "invalid") {
        results.push({ position, op_id, status: "rejected", message: err.message });
      } else {
        // A DB/transport failure is not proof that COMMIT failed. Never turn an
        // uncertain member into a rejection or carry on writing an unseen suffix.
        interrupted = true;
        results.push({
          position,
          op_id,
          status: "unknown",
          message:
            err instanceof HttpError
              ? err.message
              : "Posting could not be confirmed. Check the ledger or retry the exact batch with its original key.",
        });
      }
    }
  }
  return {
    batch: {
      op_id: batchId,
      requested: items.length,
      posted: results.filter((r) => r.status === "posted").length,
      results,
    },
    expenseCategories,
  };
}
