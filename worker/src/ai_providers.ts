// Offline wire contracts only. No transport, credentials, runtime eligibility or defaults.
// Keep payloads/results private and transient. Catalog order is unrelated to preset order.
import type { AiConnection, AiModelOption, AiProtocol } from "../../shared/ai.ts";

const catalog = [
  { provider: "gemini", protocol: "generate_content", model: "gemini-helium" },
  { provider: "gemini", protocol: "chat_completions", model: "gemini-helium" },
  { provider: "xai", protocol: "responses", model: "grok-4.7" },
  { provider: "cloudflare", protocol: "chat_completions", model: "@cf/meta/llama-3.1-8b-instruct" },
  { provider: "opencode_console", protocol: "chat_completions", model: "deepseek-v4.1-flash" },
  { provider: "deepseek", protocol: "chat_completions", model: "deepseek-flash" },
] as const satisfies readonly AiModelOption[];

export function providerCatalog(): AiModelOption[] {
  return catalog.map((entry) => ({ ...entry }));
}

type Connection = Pick<AiConnection, "provider" | "protocol" | "model" | "account_id">;
type RenderedMessages = readonly { role: "system" | "user"; content: string }[];
type RecordValue = Record<string, unknown>;
const modelFields = ["provider", "protocol", "model"] as const;
const connectionFields = [...modelFields, "account_id"] as const;
const record = (v: unknown): v is RecordValue => !!v && typeof v === "object" && !Array.isArray(v);
const ownDataField = (v: object, k: string) => {
  const field = Object.getOwnPropertyDescriptor(v, k);
  return field?.enumerable === true && Object.hasOwn(field, "value");
};
const exactDto = (v: unknown, fields: readonly string[]) =>
  record(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) &&
  Reflect.ownKeys(v).length === fields.length &&
  fields.every((k) => ownDataField(v, k));
const boundedText = (v: unknown, n: number): v is string =>
  typeof v === "string" &&
  v.length <= n &&
  v.isWellFormed() &&
  v.trim().length > 0 &&
  new TextEncoder().encode(v).length <= n;

export type ProviderRequest = Readonly<{
  url: string;
  method: "POST";
  redirect: "error";
  contentType: "application/json";
  // Credential injection belongs in an authorized, origin-bound single-send transport; never here.
  auth: "x-goog-api-key" | "bearer";
  body: string;
}>;

/** The caller explicitly projects only the four connection fields, never a credential or saved row. */
export function buildProviderRequest(
  connection: Connection,
  messages: RenderedMessages,
  maxOutputTokens: number,
): ProviderRequest | null {
  return encode(connection, messages, maxOutputTokens, false);
}

/** Exact real-recipe input, not an implicit conversion from the synthetic system/user renderer. */
export function buildTranscriptProviderRequest(
  connection: Connection,
  recipe: "transcript.extract.legacy-yaml:v1",
  messages: RenderedMessages,
  maxOutputTokens: number,
): ProviderRequest | null {
  return recipe === "transcript.extract.legacy-yaml:v1" ? encode(connection, messages, maxOutputTokens, true) : null;
}

function encode(
  connection: Connection,
  messages: RenderedMessages,
  maxOutputTokens: number,
  transcript: boolean,
): ProviderRequest | null {
  if (!exactDto(connection, connectionFields)) return null;
  const entry = catalog.find(
    (e) => e.provider === connection.provider && e.protocol === connection.protocol && e.model === connection.model,
  );
  if (!entry || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 2048) return null;
  const account = connection.account_id;
  if (
    entry.provider === "cloudflare"
      ? typeof account !== "string" || account.length !== 32 || !/^[a-f0-9]{32}$/.test(account)
      : account !== null
  )
    return null;
  if (
    !Array.isArray(messages) ||
    messages.length !== (transcript ? 1 : 2) ||
    Reflect.ownKeys(messages).length !== messages.length + 1 ||
    !ownDataField(messages, "0") ||
    (!transcript && !ownDataField(messages, "1"))
  )
    return null;
  const system = transcript ? undefined : messages[0],
    user = messages[transcript ? 0 : 1];
  if (
    (!transcript &&
      (!exactDto(system, ["role", "content"]) || system?.role !== "system" || !boundedText(system.content, 32768))) ||
    !exactDto(user, ["role", "content"]) ||
    user?.role !== "user" ||
    !boundedText(user.content, 32768)
  )
    return null;
  // Produce exactly the provider fields; no user-supplied endpoints, tools, headers or options.
  const parts = [
    ...(system ? [{ role: "system", content: system.content }] : []),
    { role: "user", content: user.content },
  ];
  let url: string;
  let body: RecordValue = { model: entry.model, messages: parts, max_tokens: maxOutputTokens, stream: false };
  let auth: ProviderRequest["auth"] = "bearer";
  switch (entry.provider) {
    case "gemini":
      if (entry.protocol === "generate_content") {
        url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent";
        body = {
          ...(system ? { systemInstruction: { parts: [{ text: system.content }] } } : {}),
          contents: [{ role: "user", parts: [{ text: user.content }] }],
          generationConfig: { maxOutputTokens },
        };
        auth = "x-goog-api-key";
      } else {
        url = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
      }
      break;
    case "xai":
      url = "https://api.grok.com/v1/responses";
      // This caps visible output, NOT billable reasoning. A separate all-token bound is required.
      body = { model: entry.model, input: parts, store: false, max_output_tokens: maxOutputTokens, stream: false };
      break;
    case "cloudflare":
      url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1/chat/completions`;
      break;
    case "opencode_console":
      url = "https://opencode.ai/inference/openai/v1/chat/completions";
      break;
    case "deepseek":
      url = "https://api.deepseek.com/chat/completions";
      break;
  }
  const encoded = JSON.stringify(body);
  if (new TextEncoder().encode(encoded).length > 40 * 1024) return null;
  return Object.freeze({
    url,
    method: "POST",
    redirect: "error",
    contentType: "application/json",
    auth,
    body: encoded,
  });
}

// These outcomes project into F's SendOutcome<string>. No response is evidence of "not_sent".
// Omitted failure billing is intentional: F retains paid reservations unless given proof of no charge.
// "accepted" is untrusted candidate text for the private validator, never a checkpoint or public result.
export type ProviderReply =
  | { kind: "accepted"; reply: string }
  | { kind: "uncertain" | "blocked" | "invalid_key" }
  | { kind: "unavailable" | "quota"; retryAfterMs?: number };

const uncertain = (): ProviderReply => ({ kind: "uncertain" });
const blocked = (): ProviderReply => ({ kind: "blocked" });
const accepted = (s: unknown): ProviderReply =>
  boundedText(s, 64 * 1024) ? { kind: "accepted", reply: s } : uncertain();

function geminiResult(body: RecordValue): ProviderReply {
  if (record(body.promptFeedback) && body.promptFeedback.blockReason) return blocked();
  const candidates = body.candidates;
  if (!Array.isArray(candidates) || candidates.length !== 1 || !record(candidates[0])) return uncertain();
  const c = candidates[0];
  if (Array.isArray(c.safetyRatings) && c.safetyRatings.some((r) => record(r) && r.blocked === true)) return blocked();
  if (
    typeof c.finishReason === "string" &&
    ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "MODEL_ARMOR"].includes(
      c.finishReason,
    )
  )
    return blocked();
  if (c.finishReason !== "STOP" || !record(c.content) || c.content.role !== "model" || !Array.isArray(c.content.parts))
    return uncertain();
  const text: string[] = [];
  for (const p of c.content.parts) {
    if (
      !record(p) ||
      typeof p.text !== "string" ||
      !p.text.isWellFormed() ||
      (Object.hasOwn(p, "thought") && typeof p.thought !== "boolean") ||
      (Object.hasOwn(p, "thoughtSignature") &&
        (typeof p.thoughtSignature !== "string" || !p.thoughtSignature.isWellFormed())) ||
      Object.keys(p).some((k) => !["text", "thought", "thoughtSignature"].includes(k))
    )
      return uncertain();
    if (p.thought !== true) text.push(p.text);
  }
  return accepted(text.join(""));
}

function responseResult(body: RecordValue): ProviderReply {
  if (
    body.status !== "completed" ||
    !Array.isArray(body.output) ||
    body.error != null ||
    body.incomplete_details != null
  )
    return uncertain();
  let result: ProviderReply | undefined;
  for (const o of body.output) {
    if (!record(o)) return uncertain();
    if (o.type === "reasoning") continue;
    if (
      o.type !== "message" ||
      o.role !== "assistant" ||
      o.status !== "completed" ||
      !Array.isArray(o.content) ||
      result
    )
      return uncertain();
    const text: string[] = [];
    for (const p of o.content) {
      if (record(p) && p.type === "refusal") return blocked();
      if (!record(p) || p.type !== "output_text" || typeof p.text !== "string") return uncertain();
      text.push(p.text);
    }
    result = accepted(text.join(""));
  }
  return result ?? uncertain();
}

function chatResult(body: RecordValue): ProviderReply {
  if (!Array.isArray(body.choices) || body.choices.length !== 1 || !record(body.choices[0])) return uncertain();
  const c = body.choices[0];
  if (c.finish_reason === "content_filter") return blocked();
  if (!record(c.message) || c.message.role !== "assistant") return uncertain();
  if (c.message.refusal) return blocked();
  if (c.finish_reason !== "stop" || c.message.tool_calls != null || c.message.function_call != null) return uncertain();
  return accepted(c.message.content);
}

// Honor integral delay-seconds or IMF-fixdate from the trusted direct response, not the prompt.
// Unrecognized or enormous values hold indefinitely instead of shortening a provider's delay.
function retryDelay(value: string | undefined, nowMs: number): { retryAfterMs?: number } {
  if (value === undefined) return {};
  if (typeof value !== "string") return { retryAfterMs: Number.MAX_SAFE_INTEGER };
  if (value.length <= 20 && /^\d+$/.test(value)) {
    const ms = Number(value) * 1000;
    return { retryAfterMs: Number.isSafeInteger(ms) ? ms : Number.MAX_SAFE_INTEGER };
  }
  const when = value.length === 29 ? Date.parse(value) : NaN;
  if (Number.isFinite(when) && new Date(when).toUTCString() === value && Number.isSafeInteger(nowMs) && nowMs >= 0)
    return { retryAfterMs: Math.max(0, when - nowMs) };
  return { retryAfterMs: Number.MAX_SAFE_INTEGER };
}

/** Decode a direct, non-redirected HTTP response. A lost response/throw after dispatch is uncertain.
 * Transport must bound reads BEFORE buffering. No response body, headers, error details, reasoning,
 * upstream metadata or tool calls are ever propagated for a failure. */
export function parseProviderReply(
  option: AiModelOption,
  status: number,
  raw: string,
  retryAfter?: string,
  nowMs = 0,
): ProviderReply {
  if (!exactDto(option, modelFields)) return uncertain();
  const entry = catalog.find(
    (e) => e.provider === option.provider && e.protocol === option.protocol && e.model === option.model,
  );
  if (!entry || !boundedText(raw, 256 * 1024)) return uncertain();
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return uncertain();
  }
  if (!record(body)) return uncertain();
  const err = body.error;
  if (status !== 200 || err != null) {
    if (!record(err)) return uncertain();
    if (status === 403 || status === 451 || err.code === "content_filter" || err.type === "content_policy_violation")
      return blocked();
    if (status === 401 && (err.code === "invalid_api_key" || err.status === "UNAUTHENTICATED"))
      return { kind: "invalid_key" };
    if (status === 503 && entry.provider === "gemini" && err.status === "UNAVAILABLE" && err.code === 503)
      return { kind: "unavailable", ...retryDelay(retryAfter, nowMs) };
    if (
      status === 429 &&
      ((entry.provider === "gemini" && err.status === "RESOURCE_EXHAUSTED" && err.code === 429) ||
        err.code === "insufficient_quota")
    )
      return { kind: "quota", ...retryDelay(retryAfter, nowMs) };
    return uncertain();
  }
  const protocol: AiProtocol = entry.protocol;
  switch (protocol) {
    case "generate_content":
      return geminiResult(body);
    case "responses":
      return responseResult(body);
    case "chat_completions":
      return chatResult(body);
  }
}
