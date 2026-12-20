import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { AI_STAGES, type AiModelOption } from "../../shared/ai.ts";
import { RECIPES } from "../src/ai_inputs.ts";
import { buildProviderRequest, parseProviderReply, providerCatalog } from "../src/ai_providers.ts";
import { renderUnit } from "../src/ai_render.ts";

const account = "0123456789abcdef0123456789abcdef";
const messages = [
  { role: "system", content: "Test rule." },
  { role: "user", content: "fictitious fixture" },
] as const;
const native = { provider: "gemini", protocol: "generate_content", model: "gemini-helium" } as const;
const compat = { ...native, protocol: "chat_completions" } as const;
const xai = { provider: "xai", protocol: "responses", model: "grok-4.7" } as const;
const cf = { provider: "cloudflare", protocol: "chat_completions", model: "@cf/meta/llama-3.1-8b-instruct" } as const;
const consoleModel = {
  provider: "opencode_console",
  protocol: "chat_completions",
  model: "deepseek-v4.1-flash",
} as const;
const direct = { provider: "deepseek", protocol: "chat_completions", model: "deepseek-flash" } as const;
const cases: [AiModelOption, string][] = [
  [native, "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent"],
  [compat, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"],
  [xai, "https://api.grok.com/v1/responses"],
  [cf, `https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1/chat/completions`],
  [consoleModel, "https://opencode.ai/inference/openai/v1/chat/completions"],
  [direct, "https://api.deepseek.com/chat/completions"],
];
const candidate = '{"evidence":"s1"}';
const chat = (text: string, finish = "stop") => ({
  choices: [
    { finish_reason: finish, message: { role: "assistant", content: text, reasoning_content: "private trace" } },
  ],
});
const gemini = (finishReason: string, parts: unknown[]) => ({
  candidates: [{ finishReason, content: { role: "model", parts } }],
});
const responseMessage = (content: unknown[]) => ({ type: "message", role: "assistant", status: "completed", content });
const response = (...output: unknown[]) => ({ status: "completed", output });
const ok = (v: unknown, o: AiModelOption) => parseProviderReply(o, 200, JSON.stringify(v));
const held = { kind: "uncertain" };

test("hold valid-looking replies that exceed complete-body or candidate UTF-8 byte limits", () => {
  assert.deepEqual(ok(chat("é".repeat(32 * 1024 + 1)), direct), held);
  assert.deepEqual(ok({ ...chat(candidate), other: "é".repeat(128 * 1024 + 1) }, direct), held);
});

test("fresh catalog copies have only the six reviewed model and protocol combinations", () => {
  const options = providerCatalog();
  assert.deepEqual(new Set(options.map((o) => JSON.stringify(o))), new Set(cases.map(([o]) => JSON.stringify(o))));
  options[0].model = "override";
  options.reverse().pop();
  assert.equal(providerCatalog().length, 6);
  assert(!providerCatalog().some((o) => o.model === "override"));
});

test("all providers build fixed origin-bound unsigned, non-redirecting envelopes; no forwarded knobs", () => {
  for (const [o, url] of cases) {
    const connection = {
      ...o,
      account_id: o.provider === "cloudflare" ? account : null,
    };
    const req = buildProviderRequest(connection, messages, 123);
    assert(req);
    assert(Object.isFrozen(req));
    assert.equal(req.url, url);
    assert.equal(req.method, "POST");
    assert.equal(req.redirect, "error");
    assert.equal(req.contentType, "application/json");
    assert.equal(req.auth, o.protocol === "generate_content" ? "x-goog-api-key" : "bearer");
    const body = JSON.parse(req.body);
    if (o.protocol === "generate_content") {
      assert.deepEqual(body, {
        systemInstruction: { parts: [{ text: messages[0].content }] },
        contents: [{ role: "user", parts: [{ text: messages[1].content }] }],
        generationConfig: { maxOutputTokens: 123 },
      });
      assert.deepEqual(ok(gemini("STOP", [{ thought: true, text: "private reasoning" }, { text: candidate }]), o), {
        kind: "accepted",
        reply: candidate,
      });
    } else if (o.protocol === "responses") {
      assert.deepEqual(body, { model: o.model, input: messages, store: false, max_output_tokens: 123, stream: false });
      assert.deepEqual(
        ok(
          response(
            { type: "reasoning", encrypted_content: "private" },
            responseMessage([{ type: "output_text", text: candidate }]),
          ),
          o,
        ),
        { kind: "accepted", reply: candidate },
      );
    } else {
      assert.deepEqual(body, { model: o.model, messages, max_tokens: 123, stream: false });
      assert.deepEqual(ok(chat(candidate), o), { kind: "accepted", reply: candidate });
    }
  }
});

test("reject unexpected connection and message fields, including raw credentials and request overrides", () => {
  const fields = { ...direct, account_id: null };
  for (const extra of [
    { key: "synthetic secret" },
    { url: "https://wrong.invalid" },
    { redirect: "follow" },
    { headers: { authorization: "synthetic secret" } },
    { model_options: {} },
    { [Symbol("unexpected")]: true },
  ])
    assert.equal(buildProviderRequest({ ...fields, ...extra }, messages, 123), null);
  assert.equal(
    buildProviderRequest(
      Object.create({ url: "https://wrong.invalid" }, Object.getOwnPropertyDescriptors(fields)),
      messages,
      123,
    ),
    null,
  );
  const getter = Object.defineProperty({ ...fields }, "account_id", {
    get() {
      assert.fail("must not invoke an accessor on the connection");
    },
  });
  assert.equal(buildProviderRequest(getter, messages, 123), null);
  for (const extra of [{ name: "synthetic" }, { tool_calls: [] }, { images: [] }]) {
    const user = { ...messages[1], ...extra };
    assert.equal(buildProviderRequest(fields, [messages[0], user], 123), null);
  }
  assert.equal(buildProviderRequest(fields, Object.assign([...messages], { notes: "extra" }), 123), null);
  const unprojected = { ...direct, account_id: null };
  assert.deepEqual(ok(chat(candidate), unprojected), held);
  const overridden = { ...direct, url: "https://wrong.invalid" };
  assert.deepEqual(ok(chat(candidate), overridden), held);
});

test("Gemini native exposes only well-formed visible text and rejects malformed thought parts before skipping them", () => {
  const reason = "synthetic private trace";
  assert.deepEqual(
    ok(
      gemini("STOP", [
        { thought: true, text: reason, thoughtSignature: "YWJj" },
        { thought: false, text: '{"evidence":' },
        { text: '"s1"}' },
      ]),
      native,
    ),
    { kind: "accepted", reply: candidate },
  );
  for (const part of [
    { thought: "true", text: reason },
    { thought: null, text: reason },
    { thought: 1, text: reason },
    { thought: true, text: reason, functionCall: { name: "unexpected" } },
    { thought: true, text: reason, thoughtSignature: {} },
    { thought: true, thoughtSignature: "YWJj" },
    { thought: true, text: "\ud800" },
  ])
    assert.deepEqual(ok(gemini("STOP", [part, { text: candidate }]), native), held);
});

test("Gemini native and compatible formats preserve Worker-rendered prompts for each recipe, including evidence aliases", async () => {
  const source = {
    workspace_id: "fixture",
    project_id: "p",
    source_kind: "notes",
    source_id: "s",
    source_revision: "1",
    verified: true,
    classes: ["notes"] as const,
    text: "Synthetic fixture.",
  };
  const hash = (v: string) => createHash("sha256").update(v).digest("hex");
  for (const stage of AI_STAGES) {
    const { source_kind, source_id, source_revision } = source;
    const plan_id = hash(
      JSON.stringify([
        "wb-ai-work/v1",
        source.workspace_id,
        source_kind,
        source_id,
        source_revision,
        RECIPES[stage],
        hash(source.text),
      ]),
    );
    const end_byte = Buffer.byteLength(source.text);
    const primary = {
      source_kind,
      source_id,
      source_revision,
      plan_id,
      ordinal: 0,
      start_byte: 0,
      end_byte,
      unit_id: hash(JSON.stringify(["wb-ai-work/v1", plan_id, 0, 0, end_byte])),
    };
    const scope = { ...source, stage, primary, context: [], allowed_classes: source.classes };
    const rendered = await renderUnit(
      {
        async readCurrent() {
          return [source];
        },
      },
      scope,
      { stage, primary, context: [] },
    );
    assert.equal(rendered.status, "ready");
    if (rendered.status !== "ready") throw Error("fixture not ready");
    for (const o of [native, compat]) {
      const req = buildProviderRequest({ ...o, account_id: null }, rendered.messages, 321);
      assert(req);
      const b = JSON.parse(req.body);
      const parts =
        o === native
          ? [b.systemInstruction.parts[0].text, b.contents[0].parts[0].text]
          : b.messages.map((m: { content: string }) => m.content);
      assert.deepEqual(
        parts,
        rendered.messages.map((m) => m.content),
      );
      assert.equal(JSON.parse(parts[1]).primary.a, "s1");
    }
  }
});

test("reject cross-provider aliases, free/Go models, malformed accounts, role injection, excessive output or escaped payload", () => {
  for (const o of [
    { ...native, model: "../gemini-helium" },
    { ...consoleModel, model: "deepseek-v4.1-flash-free" },
    { ...consoleModel, model: "deepseek-flash" },
    { ...consoleModel, provider: "opencode_go" },
    { ...cf, model: "https://other.invalid" },
    { ...xai, protocol: "chat_completions" },
    { ...direct, model: consoleModel.model },
  ]) {
    assert.equal(buildProviderRequest({ ...o, account_id: null } as never, messages, 10), null);
    assert.deepEqual(parseProviderReply(o as never, 200, JSON.stringify(chat("no"))), held);
  }
  for (const id of [
    null,
    "",
    account.slice(1),
    `${account}\n`,
    `${account}/v1`,
    "/../../auth",
    account.toUpperCase(),
  ]) {
    assert.equal(buildProviderRequest({ ...cf, account_id: id }, messages, 10), null);
  }
  assert.equal(buildProviderRequest({ ...direct, account_id: account }, messages, 10), null);
  for (const n of [0, 1.5, 2049, NaN, Infinity])
    assert.equal(buildProviderRequest({ ...direct, account_id: null }, messages, n), null);
  for (const bad of [
    [],
    messages.slice().reverse(),
    [...messages, messages[0]],
    [null, messages[1]],
    [messages[0], { role: "assistant", content: "other" }],
    [messages[0], { role: "user", content: " " }],
    [messages[0], { role: "user", content: "\0".repeat(12000) }],
    [messages[0], { role: "user", content: "\ud800" }],
  ]) {
    assert.equal(buildProviderRequest({ ...native, account_id: null }, bad as never, 1), null);
  }
});

test("refusal, truncation, missing text, unexpected tools, redirects and malformed replies never trigger fallback or expose diagnostics", () => {
  const sentinel = "do-not-return-provider-private-data";
  const refusal = { kind: "blocked" };
  for (const [o, b, expected] of [
    [native, { promptFeedback: { blockReason: "SAFETY", blockReasonMessage: sentinel } }, refusal],
    [native, gemini("SAFETY", [{ text: sentinel }]), refusal],
    [native, { candidates: [{ safetyRatings: [{ blocked: true }] }] }, refusal],
    [native, gemini("MAX_TOKENS", [{ text: sentinel }]), held],
    [native, gemini("STOP", [{ text: sentinel, functionCall: { name: "other" } }]), held],
    [native, gemini("STOP", [{ thought: true, text: sentinel }]), held],
    [native, { candidates: [{ finishReason: { toString: 1, valueOf: 1 } }] }, held],
    [xai, response(responseMessage([{ type: "refusal", refusal: sentinel }])), refusal],
    [xai, { status: "incomplete", output: [responseMessage([{ type: "output_text", text: sentinel }])] }, held],
    [xai, response({ type: "function_call", arguments: sentinel }), held],
    [xai, response(responseMessage([])), held],
    [cf, chat(sentinel, "content_filter"), refusal],
    [direct, chat(""), held],
    [consoleModel, chat(sentinel, "length"), held],
    [
      compat,
      { choices: [{ finish_reason: "stop", message: { role: "assistant", content: sentinel, tool_calls: [] } }] },
      held,
    ],
    [
      direct,
      { choices: [{ finish_reason: "stop", message: { role: "assistant", content: sentinel, refusal: sentinel } }] },
      refusal,
    ],
  ] as const)
    assert.deepEqual(ok(b, o), expected);
  for (const s of [302, 307, 408, 500, 502, 504])
    assert.deepEqual(parseProviderReply(compat, s, JSON.stringify(chat(sentinel))), held);
  for (const raw of ["", sentinel, "null", "[]", " ".repeat(300000)])
    assert.deepEqual(parseProviderReply(xai, 200, raw), held);
});

test("classify only explicit rejections; hold paid reservations and never promote a server response to not_sent", () => {
  const error = (code: unknown, status: string) =>
    JSON.stringify({ error: { code, status, message: "do not expose", billing: "free", retryAfterMs: 1 } });
  const service = error(503, "UNAVAILABLE");
  const now = Date.UTC(2026, 0, 1);
  assert.deepEqual(parseProviderReply(native, 503, service), { kind: "unavailable" });
  assert.deepEqual(parseProviderReply(native, 503, service, "3600", now), {
    kind: "unavailable",
    retryAfterMs: 3600000,
  });
  assert.deepEqual(parseProviderReply(native, 503, service, new Date(now + 60000).toUTCString(), now), {
    kind: "unavailable",
    retryAfterMs: 60000,
  });
  for (const raw of ["999999999999999999999999", "bogus"])
    assert.deepEqual(parseProviderReply(native, 503, service, raw, now), {
      kind: "unavailable",
      retryAfterMs: Number.MAX_SAFE_INTEGER,
    });
  assert.deepEqual(parseProviderReply(native, 429, error(429, "RESOURCE_EXHAUSTED")), { kind: "quota" });
  assert.deepEqual(parseProviderReply(compat, 401, error("invalid_api_key", "")), { kind: "invalid_key" });
  assert.deepEqual(parseProviderReply(xai, 403, error("no", "")), { kind: "blocked" });
  assert.deepEqual(parseProviderReply(direct, 429, error("insufficient_quota", "")), { kind: "quota" });
  for (const [o, status, raw] of [
    [native, 503, "upstream timed out"],
    [native, 503, error(503, "OTHER")],
    [cf, 503, service],
    [direct, 429, "{}"],
    [native, 200, service],
  ] as const)
    assert.deepEqual(parseProviderReply(o, status, raw), held);
});
