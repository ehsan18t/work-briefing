// Response helpers. Authenticated data is never cached.

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: Record<string, unknown> | undefined;

  constructor(status: number, code: string, message: string, body?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store", ...headers },
  });
}

export function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    return json({ error: err.code, message: err.message, ...(err.body ?? {}) }, err.status);
  }
  console.error("unhandled", err instanceof Error ? err.name : "unknown");
  return json({ error: "internal", message: "Something went wrong. Try again." }, 500);
}

export async function body<T>(req: Request): Promise<T> {
  const type = req.headers.get("Content-Type") ?? "";
  if (!type.includes("application/json")) throw new HttpError(415, "bad_request", "Send JSON.");
  const text = await req.text();
  if (text.length > 256_000) throw new HttpError(413, "too_large", "The request is too large.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text || "{}");
  } catch {
    throw new HttpError(400, "bad_request", "The request body is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "bad_request", "The request body must be a JSON object.");
  }
  return parsed as T;
}

export function cookies(req: Request): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (req.headers.get("Cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      const raw = part.slice(i + 1).trim();
      let val = raw;
      try {
        val = decodeURIComponent(raw);
      } catch {
        // Keep raw value if an unrelated cookie on the domain has malformed percent-encoding.
      }
      out.set(part.slice(0, i).trim(), val);
    }
  }
  return out;
}

export function setCookie(name: string, value: string, maxAge: number, path = "/"): string {
  return `${name}=${encodeURIComponent(value)}; Path=${path}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export function bearer(req: Request): string {
  const h = req.headers.get("Authorization") ?? "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}

export function redirect(location: string, headers: Record<string, string>[] = []): Response {
  const h = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const set of headers) for (const [k, v] of Object.entries(set)) h.append(k, v);
  return new Response(null, { status: 302, headers: h });
}
