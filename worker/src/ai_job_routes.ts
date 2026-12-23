// Job-key authenticated route broker for Refresh / Morning schedule jobs.
// Mirrors /api/job/google-token: resolves only the authenticated user's assigned AI presets.
import { AI_STAGES, type AiProtocol, type AiProvider, type AiStage } from "../../shared/ai.ts";
import { providerCatalog } from "./ai_providers.ts";
import { aiCredentialPurpose } from "./ai_settings.ts";
import { b64url, fromB64url, open } from "./crypto.ts";
import { num, str } from "./db.ts";
import { body, HttpError, json } from "./http.ts";
import { control, type User } from "./users.ts";

const JOB_CONTEXTS = ["interactive", "morning"] as const;
type JobContext = (typeof JOB_CONTEXTS)[number];

export type BrokeredAiRoute = {
  id: string;
  name: string;
  provider: AiProvider;
  protocol: AiProtocol;
  model: string;
  account_id: string | null;
  api_key: string;
};

export type BrokeredStagePreset = {
  preset_id: string;
  preset_name: string;
  routes: BrokeredAiRoute[];
};

export type JobAiRoutesResponse = {
  context: JobContext;
  stages: Record<AiStage, BrokeredStagePreset | null>;
};

function vaultKey(env: Env): string | null {
  const secret = env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY;
  if (!secret || !/^[A-Za-z0-9_-]{43}$/.test(secret)) return null;
  const raw = fromB64url(secret);
  if (raw.length !== 32 || b64url(raw) !== secret) return null;
  try {
    if (env.APP_KEY && b64url(fromB64url(env.APP_KEY)) === secret) return null;
  } catch {
    return null;
  }
  return secret;
}

export async function resolveJobAiRoutes(env: Env, userId: string, context: JobContext): Promise<JobAiRoutesResponse> {
  const c = control(env);
  const [bindingRows = [], routeRows = []] = await c.tx(
    [
      {
        sql: `SELECT b.stage, b.preset_id, p.name AS preset_name
              FROM ai_bindings b
              JOIN ai_presets p ON p.user_id = b.user_id AND p.id = b.preset_id AND p.deleted = 0
              WHERE b.user_id = ? AND b.context = ? AND b.preset_id IS NOT NULL`,
        args: [userId, context],
      },
      {
        sql: `WITH bound(preset_id) AS (
                SELECT DISTINCT preset_id FROM ai_bindings
                WHERE user_id = ? AND context = ? AND preset_id IS NOT NULL
              )
              SELECT r.preset_id, r.position, c.id, c.name, c.provider, c.protocol, c.model, c.account_id,
                     c.credential_revision, k.key_version, k.ciphertext
              FROM bound b
              JOIN ai_presets p ON p.user_id = ? AND p.id = b.preset_id AND p.deleted = 0
              JOIN ai_preset_routes r ON r.user_id = p.user_id AND r.preset_id = p.id
              JOIN ai_connections c ON c.user_id = r.user_id AND c.id = r.connection_id
                                   AND c.deleted = 0 AND c.enabled = 1
              JOIN ai_credentials k ON k.user_id = c.user_id AND k.connection_id = c.id
                                   AND k.credential_revision = c.credential_revision
              ORDER BY r.preset_id, r.position`,
        args: [userId, context, userId],
      },
    ],
    undefined,
    "read",
  );

  const stages: Record<AiStage, BrokeredStagePreset | null> = {
    transcript_extraction: null,
    task_note_extraction: null,
    evidence_review: null,
  };
  if (!bindingRows.length || !routeRows.length) {
    return { context, stages };
  }

  const catalog = providerCatalog();
  const allowedRoutes = routeRows.filter((r) =>
    catalog.some((m) => m.provider === r.provider && m.protocol === r.protocol && m.model === r.model),
  );
  if (!allowedRoutes.length) {
    return { context, stages };
  }

  const secret = vaultKey(env);
  if (!secret) {
    throw new HttpError(503, "ai_key_unavailable", "PROVIDER_CREDENTIALS_ENCRYPTION_KEY is not configured.");
  }

  // Deduplicate decryptions if multiple stages share the same preset/connection.
  const decryptedByConn = new Map<string, string>();
  const routesByPreset = new Map<string, BrokeredAiRoute[]>();
  for (const r of allowedRoutes) {
    const presetId = str(r.preset_id);
    const connId = str(r.id);
    const credRev = num(r.credential_revision);
    const keyVer = num(r.key_version);
    if (keyVer !== 1) {
      throw new HttpError(503, "ai_key_unavailable", "Unsupported AI credential key version.");
    }
    let apiKey = decryptedByConn.get(connId);
    if (apiKey === undefined) {
      try {
        apiKey = await open(secret, aiCredentialPurpose(userId, connId, credRev, keyVer), str(r.ciphertext));
      } catch {
        throw new HttpError(503, "ai_key_unavailable", "Could not decrypt stored AI provider credential.");
      }
      decryptedByConn.set(connId, apiKey);
    }
    const list = routesByPreset.get(presetId) ?? [];
    list.push({
      id: connId,
      name: str(r.name),
      provider: str(r.provider) as AiProvider,
      protocol: str(r.protocol) as AiProtocol,
      model: str(r.model),
      account_id: r.account_id === null ? null : str(r.account_id),
      api_key: apiKey,
    });
    routesByPreset.set(presetId, list);
  }

  for (const b of bindingRows) {
    const stage = str(b.stage);
    if (!AI_STAGES.some((s) => s === stage)) continue;
    const presetId = str(b.preset_id);
    const routes = routesByPreset.get(presetId);
    if (routes?.length) {
      stages[stage as AiStage] = {
        preset_id: presetId,
        preset_name: str(b.preset_name),
        routes,
      };
    }
  }

  return { context, stages };
}

export async function handleJobAiRoutes(req: Request, env: Env, user: User): Promise<Response> {
  const raw = await body<Record<string, unknown>>(req);
  if (Object.keys(raw).some((k) => k !== "context")) {
    throw new HttpError(400, "invalid_ai_request", "Unexpected request field.");
  }
  const ctxRaw = raw.context ?? "interactive";
  if (typeof ctxRaw !== "string" || !JOB_CONTEXTS.some((c) => c === ctxRaw)) {
    throw new HttpError(400, "invalid_ai_request", "Context must be interactive or morning.");
  }
  const context: JobContext = ctxRaw === "morning" ? "morning" : "interactive";
  return json(await resolveJobAiRoutes(env, user.id, context));
}
