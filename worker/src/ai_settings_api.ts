// Private session API for configuration ONLY. No provider client, inference or grant path.
import type { AiModelOption } from "../../shared/ai.ts";
import type { AiSettingsResponse } from "../../shared/ai_settings_api.ts";
import { AiSettingsStore } from "./ai_settings.ts";
import { b64url, fromB64url } from "./crypto.ts";
import { body, HttpError, json } from "./http.ts";
import { control } from "./users.ts";

// Exact tuples covered by offline configuration tests. These are not statements about runtime eligibility.
const CATALOG: readonly AiModelOption[] = [
  { provider: "opencode_console", protocol: "chat_completions", model: "deepseek-v4.1-flash" },
  { provider: "deepseek", protocol: "chat_completions", model: "deepseek-flash" },
];
function keyV1(env: Env) {
  const secret = env.AI_SETTINGS_KEY_V1;
  if (!secret || !/^[A-Za-z0-9_-]{43}$/.test(secret)) return;
  const raw = fromB64url(secret);
  if (raw.length !== 32 || b64url(raw) !== secret) return;
  // A separately named binding must not simply contain APP_KEY (including alternate base64 encodings).
  try {
    if (env.APP_KEY && b64url(fromB64url(env.APP_KEY)) === secret) return;
  } catch {
    // A malformed app key must not break revocation or make a credential writable.
    return;
  }
  return { version: 1, secret };
}
function unavailable(): never {
  throw new HttpError(503, "ai_settings_unavailable", "AI configuration writes are unavailable.");
}
function notFound(): never {
  throw new HttpError(404, "not_found", "AI settings endpoint not available.");
}
type Payload = Record<string, unknown>;
async function payload(req: Request, keys: string[]): Promise<Payload> {
  const value = await body<Payload>(req);
  if (Object.keys(value).some((k) => !keys.includes(k)) || keys.some((k) => !Object.hasOwn(value, k)))
    throw new HttpError(400, "invalid_ai_settings", "Invalid AI configuration request.");
  return value;
}
function revision(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
    throw new HttpError(400, "invalid_ai_settings", "A settings revision is required.");
  return v;
}
export async function handleAiSettings(req: Request, env: Env, userId: string, path: string): Promise<Response> {
  const configuration = env.AI_SETTINGS_CONFIG === "enabled";
  const key = configuration ? keyV1(env) : undefined;
  const capabilities: AiSettingsResponse["capabilities"] = {
    configuration,
    key_write: Boolean(key && CATALOG.length),
    runtime: false,
  };
  const reading = req.method === "GET" && path === "/api/ai/settings";
  if (!configuration)
    return reading ? json({ capabilities, catalog: [], settings: null } satisfies AiSettingsResponse) : notFound();
  const store = new AiSettingsStore(control(env), userId, { catalog: CATALOG, ...(key ? { key } : {}) });
  if (reading)
    return json({ capabilities, catalog: CATALOG, settings: await store.read() } satisfies AiSettingsResponse);
  // Key loss pauses configuration, never revocation; runtime is always off in this slice.
  const writable = () => {
    if (!capabilities.key_write) unavailable();
  };
  const { method } = req;
  const entity = /^\/api\/ai\/(connections|presets)\/([a-f0-9-]{36})(\/enabled)?$/.exec(path);
  const id = entity?.[2];
  const connection = entity?.[1] === "connections";
  if (entity && id) {
    if (entity[3]) {
      if (!connection || method !== "POST") return notFound();
      const p = await payload(req, ["expected_revision", "enabled"]);
      if (p.enabled !== false) writable();
      return json(await store.setConnectionEnabled(id, revision(p.expected_revision), p.enabled));
    }
    if (method === "DELETE") {
      const p = await payload(req, ["expected_revision", "settings_revision"]);
      const [row, overview] = [revision(p.expected_revision), revision(p.settings_revision)];
      return json(
        connection ? await store.deleteConnection(id, row, overview) : await store.deletePreset(id, row, overview),
      );
    }
    if (method === "PATCH") {
      writable();
      const p = await payload(req, ["expected_revision", "draft"]);
      return json(
        connection
          ? await store.updateConnection(id, revision(p.expected_revision), p.draft)
          : await store.updatePreset(id, revision(p.expected_revision), p.draft),
      );
    }
    return notFound();
  }
  if (method === "POST" && (path === "/api/ai/connections" || path === "/api/ai/presets")) {
    writable();
    const p = await payload(req, ["draft"]);
    return json(
      path.endsWith("/connections") ? await store.createConnection(p.draft) : await store.createPreset(p.draft),
      201,
    );
  }
  const context = /^\/api\/ai\/bindings\/(interactive|morning|mcp)$/.exec(path)?.[1];
  if (context && method === "PUT") {
    writable();
    const p = await payload(req, ["changes"]);
    return json({ bindings: await store.setBindings(context, p.changes) });
  }
  return notFound();
}
