// Unmounted. Only compose after real owner session resolution, current scope proof, and operator runtime gates exist.
import { DATA_CLASSES, type PreviewClass, TRANSCRIPT_STAGE } from "../../shared/ai_preview.ts";
import type { ConsentStore, PreviewPrincipal } from "./ai_preview.ts";
import { HttpError, json } from "./http.ts";

type Session = PreviewPrincipal & { email: string };
function bad(): never {
  throw new HttpError(400, "invalid_ai_request", "Invalid AI request.");
}

const MAX_REQUEST_BYTES = 16 * 1024;
/** The two permission DTOs are flat JSON objects with string/boolean values or arrays of strings.
 * Parse only that grammar so duplicate *decoded* field names cannot gain last-name-wins meaning. */
async function permissionBody(req: Request): Promise<Record<string, unknown>> {
  const media = req.headers.get("Content-Type") ?? "";
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(media.trim()))
    throw new HttpError(415, "bad_request", "Send JSON.");
  if (!req.body) bad();
  const reader = req.body.getReader();
  const bytes = new Uint8Array(MAX_REQUEST_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > bytes.length) {
        void reader.cancel().catch(() => {});
        throw new HttpError(413, "too_large", "The request is too large.");
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  let input: string;
  try {
    input = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
  } catch {
    return bad();
  }
  const white = /[ \r\n\t]*/y;
  const token = /"(?:[^"\\]|\\.)*"/y;
  let at = 0;
  const skip = () => {
    white.lastIndex = at;
    white.exec(input);
    at = white.lastIndex;
  };
  const pop = (ch: string) => {
    skip();
    if (!input.startsWith(ch, at)) return false;
    at += ch.length;
    return true;
  };
  const string = (): string => {
    skip();
    token.lastIndex = at;
    const match = token.exec(input)?.[0];
    if (match === undefined) bad();
    at = token.lastIndex;
    try {
      return JSON.parse(match) as string;
    } catch {
      return bad();
    }
  };
  const result: Record<string, unknown> = Object.create(null);
  if (!pop("{")) bad();
  if (!pop("}")) {
    do {
      const key = string();
      if (Object.hasOwn(result, key) || !pop(":")) bad();
      if (pop("[")) {
        const values: string[] = [];
        if (!pop("]")) {
          do {
            values.push(string());
          } while (pop(","));
          if (!pop("]")) bad();
        }
        result[key] = values;
      } else if (pop("true")) result[key] = true;
      else if (pop("false")) result[key] = false;
      else result[key] = string();
    } while (pop(","));
    if (!pop("}")) bad();
  }
  skip();
  if (at !== input.length) bad();
  return result;
}

const id = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 256 &&
  v.trim() === v &&
  v.isWellFormed() &&
  !Array.from(v).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const uuid = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const only = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every((k) => keys.includes(k));
export async function handleAiConsent(req: Request, session: Session | null, store: ConsentStore): Promise<Response> {
  const url = new URL(req.url);
  if (req.method !== "POST" || url.search || !["/api/ai/preview", "/api/ai/consents"].includes(url.pathname))
    throw new HttpError(404, "not_found", "Not found.");
  if (!session?.ownerId || !session.workspaceId || !session.email)
    throw new HttpError(401, "signed_out", "Sign in to continue.");
  if (
    req.headers.get("X-Requested-With") !== "briefing" ||
    (req.headers.has("origin") && req.headers.get("origin") !== url.origin)
  )
    throw new HttpError(403, "csrf", "Same-origin request required.");
  const account = req.headers.get("X-Briefing-Account");
  if (account && account.toLowerCase() !== session.email.toLowerCase())
    throw new HttpError(409, "account_changed", "Reload after changing accounts.");
  const p = { ownerId: session.ownerId, workspaceId: session.workspaceId };
  const data = await permissionBody(req);
  if (url.pathname === "/api/ai/preview") {
    const { stage, source_id, preset_override_id } = data;
    if (
      !only(data, ["stage", "source_id", "preset_override_id"]) ||
      stage !== TRANSCRIPT_STAGE ||
      !id(source_id) ||
      (Object.hasOwn(data, "preset_override_id") && !uuid(preset_override_id))
    )
      bad();
    return json(
      await store.preview(p, {
        stage,
        source_id,
        ...(preset_override_id ? { preset_override_id: preset_override_id as string } : {}),
      }),
    );
  }
  const { confirm, paid, preview_id, approved_connection_ids, approved_data_classes } = data;
  if (
    !only(data, ["confirm", "paid", "preview_id", "approved_connection_ids", "approved_data_classes"]) ||
    confirm !== true ||
    paid !== false ||
    !uuid(preview_id) ||
    !Array.isArray(approved_connection_ids) ||
    !approved_connection_ids.length ||
    approved_connection_ids.length > 32 ||
    !approved_connection_ids.every(uuid) ||
    !Array.isArray(approved_data_classes) ||
    !approved_data_classes.length ||
    approved_data_classes.length > DATA_CLASSES.length ||
    !approved_data_classes.every((v) => DATA_CLASSES.includes(v))
  )
    bad();
  return json(
    await store.confirm(p, {
      confirm,
      paid,
      preview_id,
      approved_connection_ids,
      approved_data_classes: approved_data_classes as PreviewClass[],
    }),
  );
}
