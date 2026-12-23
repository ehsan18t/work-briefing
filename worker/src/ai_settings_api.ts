// Private session API for configuration ONLY. No provider client, inference or grant path.
import type { AiSettingsResponse } from "../../shared/ai_settings_api.ts";
import { providerCatalog } from "./ai_providers.ts";
import { AiSettingsStore } from "./ai_settings.ts";
import { b64url, fromB64url } from "./crypto.ts";
import { body, HttpError, json } from "./http.ts";
import { control } from "./users.ts";

function keyV1(env: Env) {
  const secret = env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY;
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
  // Catalog entries are configuration choices, not grants, default routes or a fallback order.
  const catalog = providerCatalog();
  const key = keyV1(env);
  const capabilities: AiSettingsResponse["capabilities"] = {
    key_write: Boolean(key && catalog.length),
    runtime: false,
  };
  const reading = req.method === "GET" && path === "/api/ai/settings";
  const store = new AiSettingsStore(control(env), userId, { catalog, ...(key ? { key } : {}) });
  if (reading) return json({ capabilities, catalog, settings: await store.read() } satisfies AiSettingsResponse);
  // Presets store preferences only. The vault key gates connection writes, never revocation.
  const connectionWritable = () => {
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
      if (p.enabled !== false) connectionWritable();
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
      if (connection) connectionWritable();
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
    if (path.endsWith("/connections")) connectionWritable();
    const p = await payload(req, ["draft"]);
    return json(
      path.endsWith("/connections") ? await store.createConnection(p.draft) : await store.createPreset(p.draft),
      201,
    );
  }
  const context = /^\/api\/ai\/bindings\/(interactive|morning|mcp)$/.exec(path)?.[1];
  if (context && method === "PUT") {
    const p = await payload(req, ["changes"]);
    return json({ bindings: await store.setBindings(context, p.changes) });
  }
  return notFound();
}
