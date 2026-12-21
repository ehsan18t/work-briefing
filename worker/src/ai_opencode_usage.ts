// Offline, control-side accounting only. No admission path, network, credential, or budget mutation.
// First-party evidence checked 2026-12-21: https://opencode.ai/docs/console/models/ (endpoint and USD/1M),
// https://opencode.ai/docs/console/api/inference/#cost (billed token breakdown; response cost precedes debit).
// This versioned snapshot uses the NON-promotional list prices. It does not attest future prices.
export const CONSOLE_1214 = Object.freeze({
  provider: "opencode_console",
  protocol: "chat_completions",
  model: "deepseek-v4.1-flash",
  endpoint: "https://opencode.ai/inference/openai/v1/chat/completions",
  rateEpoch: "console-1214-list-usd-2026-12-21:v1",
  currency: "USD",
} as const);
const rates = { input: 300_000n, cachedRead: 6_000n, output: 1_200_000n }; // µUSD per million tokens
const million = 1_000_000n;
const natural = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const safe = (v: bigint) => (v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : null);
const ceil = (v: bigint, d: bigint) => (v + d - 1n) / d;
const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_:./-]{0,159}$/.test(v);
function exact(v: unknown, keys: readonly string[]): v is Record<string, unknown> {
  return (
    !!v &&
    typeof v === "object" &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) &&
    Reflect.ownKeys(v).length === keys.length &&
    keys.every((k) => {
      const d = Object.getOwnPropertyDescriptor(v, k);
      return !!d && d.enumerable === true && Object.hasOwn(d, "value");
    })
  );
}

// The Console docs specify billed output INCLUDES reasoning, but do not establish that the actual
// max_tokens field on this model/endpoint enforces that same all-billed-output bound. A model limit,
// promotion, usage estimate, subscription allowance, or request-start Console budget is not that guarantee.
// https://opencode.ai/docs/console/budgets/#when-a-budget-is-reached
export const console1214Admission = Object.freeze({
  eligible: false,
  reason: "unverified_all_billed_output_cap",
} as const);

type AllTokens = Readonly<{ inputTokens: number; cachedReadTokens: number | null; allOutputTokens: number }>;
/** Offline list-rate arithmetic, NOT a quote for a live request. Input includes cache; output includes reasoning.
 * An unattributable cache hit gets no discount. No cache-write price is published for this model. */
export function consoleListCeilingMicros(tokens: AllTokens, rateEpoch: string): number | null {
  if (rateEpoch !== CONSOLE_1214.rateEpoch || !exact(tokens, ["inputTokens", "cachedReadTokens", "allOutputTokens"]))
    return null;
  const { inputTokens: i, cachedReadTokens: c, allOutputTokens: o } = tokens;
  if (!natural(i) || !natural(o) || (c !== null && (!natural(c) || c > i)) || safe(BigInt(i) + BigInt(o)) === null)
    return null;
  const cached = BigInt(c ?? 0);
  return safe(ceil((BigInt(i) - cached) * rates.input + cached * rates.cachedRead + BigInt(o) * rates.output, million));
}

const tokenKeys = ["input", "output", "reasoning", "cache_read", "cache_write_5m", "cache_write_1h"] as const;
/** Strict decoder for the official opencode.tokens projection, not completion_tokens, visible text, or list_cost. */
export function decodeConsoleTokens(v: unknown): AllTokens | null {
  if (!exact(v, tokenKeys)) return null;
  const { input, output, reasoning, cache_read: cached } = v;
  if (
    !natural(input) ||
    !natural(output) ||
    !natural(reasoning) ||
    reasoning > output ||
    !natural(cached) ||
    v.cache_write_5m !== 0 ||
    v.cache_write_1h !== 0 ||
    safe(BigInt(input) + BigInt(cached) + BigInt(output)) === null
  )
    return null;
  return Object.freeze({ inputTokens: input + cached, cachedReadTokens: cached, allOutputTokens: output });
}

// A posted debit adapter must preserve an exact decimal from the source, never stringify a parsed binary float.
function chargeMicros(usd: unknown) {
  if (typeof usd !== "string" || usd.length > 32 || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/.test(usd)) return null;
  const [units, fraction = ""] = usd.split(".");
  if (units === undefined) return null;
  const divisor = 10n ** BigInt(fraction.length);
  const amount = BigInt(units) * divisor + BigInt(fraction || "0");
  return amount > 0n ? safe(ceil(amount * million, divisor)) : null;
}

type Identity = Readonly<
  typeof CONSOLE_1214 & { providerWorkspaceId: string; serviceAccountId: string; requestId: string }
>;
export type ConsoleAttemptHold = Readonly<
  Identity & { attemptId: string; credentialRevision: number; heldMicros: number }
>;
const identity = [
  ...Object.keys(CONSOLE_1214),
  "providerWorkspaceId",
  "serviceAccountId",
  "requestId",
] as (keyof Identity)[];
const held = Object.freeze({ kind: "retain_full_hold" } as const);
/** Offline joining contract. The control journal must have bound this UNIQUE provider request to exactly one
 * attempt, credential revision and verified provider workspace/service account (never a key label or local pool).
 * readPostedDebit is a trusted independent reader, NOT supplied by the job, model, or inference response.
 * It must return its own normalized, posted per-request balance record, not copy fields from the lookup, infer
 * a debit from a balance delta, or look up daily aggregates (https://opencode.ai/docs/console/api/usage-export/).
 * No such production reader is installed. This decision neither releases money nor authorizes a retry. */
export function matchConsolePostedDebit(
  hold: ConsoleAttemptHold,
  readPostedDebit: (providerWorkspaceId: string, requestId: string) => unknown,
) {
  try {
    if (
      !exact(hold, [...identity, "attemptId", "credentialRevision", "heldMicros"]) ||
      !(Object.keys(CONSOLE_1214) as (keyof typeof CONSOLE_1214)[]).every((k) => hold[k] === CONSOLE_1214[k]) ||
      ![hold.providerWorkspaceId, hold.serviceAccountId, hold.requestId, hold.attemptId].every(id) ||
      !natural(hold.credentialRevision) ||
      hold.credentialRevision === 0 ||
      !natural(hold.heldMicros) ||
      !hold.heldMicros
    )
      return held;
    const saved = Object.freeze({ ...hold });
    const row = readPostedDebit(saved.providerWorkspaceId, saved.requestId);
    if (
      !exact(row, [...identity, "kind", "billing_source", "chargedUsd", "tokens"]) ||
      row.kind !== "posted_request_debit" ||
      row.billing_source !== "balance" ||
      !identity.every((k) => row[k] === saved[k])
    )
      return held;
    const tokens = decodeConsoleTokens(row.tokens);
    const ceiling = tokens && consoleListCeilingMicros(tokens, saved.rateEpoch);
    const micros = chargeMicros(row.chargedUsd);
    if (micros === null || ceiling === null || micros > ceiling || micros > saved.heldMicros) return held;
    return Object.freeze({
      kind: "matched_posted_debit",
      hold: saved,
      chargedUsd: row.chargedUsd as string,
      chargedMicrosCeiling: micros,
      tokens,
    } as const);
  } catch {
    return held;
  }
}
