// Positive runtime projection shared by REST, MCP (each item) and parsed Telegram intents.
import { HttpError } from "./http.ts";

export const PUBLIC_TRANSACTION_FIELDS = [
  "kind",
  "amount_minor",
  "amount",
  "fee_minor",
  "fee",
  "account_id",
  "account",
  "to_account_id",
  "to_account",
  "category",
  "merchant",
  "source",
  "note",
  "tags",
  "occurred_on",
  "budget_month",
  "my_share_minor",
  "my_share",
  "op_id",
  "allow_duplicate",
  "split_with",
] as const;
export const PUBLIC_SPLIT_FIELDS = ["person", "amount_minor", "amount"] as const;
type Share = Partial<Record<(typeof PUBLIC_SPLIT_FIELDS)[number], unknown>>;
type LogTransactionInput = Partial<
  Record<Exclude<(typeof PUBLIC_TRANSACTION_FIELDS)[number], "split_with">, unknown>
> & {
  split_with?: Share[];
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function projectTransaction(value: unknown): LogTransactionInput {
  if (!record(value)) throw new HttpError(422, "invalid", "Transaction payload must be an object.");
  const out: LogTransactionInput = {};
  for (const field of PUBLIC_TRANSACTION_FIELDS) {
    if (!Object.hasOwn(value, field)) continue;
    if (field === "split_with") {
      if (Array.isArray(value.split_with)) {
        out.split_with = value.split_with.filter(record).map((person) => {
          const share: Share = {};
          for (const f of PUBLIC_SPLIT_FIELDS) if (Object.hasOwn(person, f)) share[f] = person[f];
          return share;
        });
      }
    } else {
      out[field] = value[field];
    }
  }
  return out;
}

/** No truncation: two caller keys that share a prefix are not the same instruction. */
export function postingKey(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || !value.trim() || value.trim().length > 120) {
    throw new HttpError(422, "invalid", "op_id must be a non-empty string of at most 120 characters.");
  }
  return value.trim();
}
