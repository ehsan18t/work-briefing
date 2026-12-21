import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONSOLE_1214,
  type ConsoleAttemptHold,
  console1214Admission,
  consoleListCeilingMicros,
  decodeConsoleTokens,
  matchConsolePostedDebit,
} from "../src/ai_opencode_usage.ts";
import { buildProviderRequest } from "../src/ai_providers.ts";

const hold = (): ConsoleAttemptHold => ({
  ...CONSOLE_1214,
  providerWorkspaceId: "ws-demo",
  serviceAccountId: "svc-demo",
  requestId: "provider-request-1",
  attemptId: "app-attempt-7",
  heldMicros: 100,
  credentialRevision: 2,
});
const buckets = () => ({ input: 70, output: 60, reasoning: 45, cache_read: 100, cache_write_5m: 0, cache_write_1h: 0 });
const debit = () => ({
  ...CONSOLE_1214,
  providerWorkspaceId: "ws-demo",
  serviceAccountId: "svc-demo",
  requestId: "provider-request-1",
  kind: "posted_request_debit",
  billing_source: "balance",
  chargedUsd: "0.000013008",
  tokens: buckets(),
});
const retained = { kind: "retain_full_hold" };
const check = (row: unknown, h: ConsoleAttemptHold = hold()) => matchConsolePostedDebit(h, () => row);
const price = (
  inputTokens: number,
  allOutputTokens: number,
  cachedReadTokens: number | null = null,
  epoch: string = CONSOLE_1214.rateEpoch,
) => consoleListCeilingMicros({ inputTokens, allOutputTokens, cachedReadTokens }, epoch);

test("exact metered OpenCode 1214 is the existing wire option; no admission even with perfect evidence", () => {
  const wire = buildProviderRequest(
    { provider: CONSOLE_1214.provider, protocol: CONSOLE_1214.protocol, model: CONSOLE_1214.model, account_id: null },
    [
      { role: "system", content: "fixture" },
      { role: "user", content: "fixture" },
    ],
    123,
  );
  assert.equal(wire?.url, CONSOLE_1214.endpoint);
  assert.deepEqual(JSON.parse(wire?.body ?? "null").max_tokens, 123);
  assert.deepEqual(console1214Admission, { eligible: false, reason: "unverified_all_billed_output_cap" });
  assert.ok(Object.isFrozen(console1214Admission));
});

test("pinned USD list rates, shared one-micro ceiling, unattributed reads at worst case", () => {
  assert.equal(price(1_000_000, 0), 300_000);
  assert.equal(price(1_000_000, 0, 1_000_000), 6_000);
  assert.equal(price(1_000_000, 1_000_000, 200_000), 1_441_200);
  assert.equal(price(1, 1, 1), 2);
  assert.equal(price(1, 0, 1), 1);
  for (const x of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(price(x, 0), null);
    assert.equal(price(0, x), null);
    assert.equal(price(1, 0, x), null);
  }
  assert.equal(price(2, 0, 3), null);
  assert.equal(price(2, 0, 1, "unverified-new-epoch"), null);
  assert.equal(price(Number.MAX_SAFE_INTEGER, 1), null);
  assert.equal(price(0, Number.MAX_SAFE_INTEGER), null);
  assert.equal(price(Number.MAX_SAFE_INTEGER, 0), 2702159776422298);
});

test("official disjoint input and inclusive output preserve hidden reasoning exactly once", () => {
  assert.deepEqual(decodeConsoleTokens(buckets()), { inputTokens: 170, cachedReadTokens: 100, allOutputTokens: 60 });
  assert.equal(price(170, 60, 100), 94);
  assert.deepEqual(decodeConsoleTokens({ ...buckets(), reasoning: 60 }), decodeConsoleTokens(buckets()));
  for (const bad of [
    { reasoning: 61 },
    { output: null },
    { output: -1 },
    { input: 0.5 },
    { cache_read: undefined },
    { cache_read: Number.MAX_SAFE_INTEGER },
    { cache_write_1h: 1 },
    { cache_write_5m: 10 },
    { audio: 1 },
    { output_tokens: 15 },
  ])
    assert.equal(decodeConsoleTokens({ ...buckets(), ...bad }), null);
  assert.equal(decodeConsoleTokens({ prompt_tokens: 170, completion_tokens: 15 }), null);
});

test("only an independently looked-up final per-request balance debit yields an exact decimal and integer ceiling", () => {
  const h = hold();
  const got = matchConsolePostedDebit(h, (workspace, requestId) => {
    assert.equal(workspace, "ws-demo");
    assert.equal(requestId, "provider-request-1");
    Object.assign(h, { heldMicros: 1, serviceAccountId: "changed" });
    return debit();
  });
  assert.equal(got.kind, "matched_posted_debit");
  if (got.kind !== "matched_posted_debit") assert.fail();
  assert.deepEqual(got.hold, hold());
  assert.ok(Object.isFrozen(got.hold));
  assert.equal(got.chargedUsd, "0.000013008");
  assert.equal(got.chargedMicrosCeiling, 14);
  assert.deepEqual(got.tokens, { inputTokens: 170, cachedReadTokens: 100, allOutputTokens: 60 });
  assert.equal(check({ ...debit(), chargedUsd: "0.000000000000000001" }).kind, "matched_posted_debit");
});

test("missing, rounded, mismatched or ambiguous billing data keeps the entire hold", () => {
  for (const x of [
    null,
    {},
    { usage: { cost: 0.000013008, opencode: { billing_source: "balance", tokens: buckets() } } },
    ...["go", "go-plus", "free", "byok"].map((billing_source) => ({ ...debit(), billing_source })),
    ...[
      { providerWorkspaceId: "other" },
      { serviceAccountId: "other" },
      { requestId: "other" },
      { currency: "EUR" },
      { model: "deepseek-v4.1-flash-free" },
      { model: "deepseek-v4.1-flash-fast" },
      { endpoint: "https://opencode.ai/inference/go/openai/v1/chat/completions" },
      { provider: "deepseek" },
      { protocol: "responses" },
      { rateEpoch: "tomorrow" },
      { estimated: true },
      { allowance: 12 },
      { list_cost: 1 },
      { kind: "daily_export" },
      { tokens: { ...buckets(), reasoning: 61 } },
      { tokens: null },
    ].map((x) => ({ ...debit(), ...x })),
    ...[
      null,
      undefined,
      0.000013008,
      -1,
      "0",
      "0.000000",
      "1e-5",
      " 0.00001",
      "0.00001 ",
      "-0.01",
      ".01",
      "01",
      "0.",
      "0.0001",
      "9007199254740992",
    ].map((chargedUsd) => ({ ...debit(), chargedUsd })),
    Object.create(debit()),
  ])
    assert.deepEqual(check(x), retained);
  assert.deepEqual(check(debit(), { ...hold(), heldMicros: 13 }), retained);
  assert.deepEqual(check(debit(), { ...hold(), credentialRevision: 0 }), retained);
  assert.deepEqual(
    matchConsolePostedDebit(hold(), () => {
      throw new Error("unavailable");
    }),
    retained,
  );
  const fake = { ...debit(), serviceAccountId: "other" };
  assert.deepEqual(check(fake, { ...hold(), serviceAccountId: "" }), retained);
  assert.deepEqual(check(debit(), Object.assign(hold(), { model: "forged" })), retained);
  let called = false;
  const accessor = Object.defineProperty(debit(), "chargedUsd", {
    enumerable: true,
    get() {
      called = true;
      return "0.000001";
    },
  });
  assert.deepEqual(check(accessor), retained);
  assert.equal(called, false);
});
