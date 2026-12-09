// Random secrets, hashes for stored keys, and AES-GCM for tokens kept at rest.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(text: string): Uint8Array {
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

/** A high-entropy secret with a readable prefix, e.g. wbj_… for job keys. */
export function secret(prefix: string, bytes = 32): string {
  return `${prefix}_${b64url(crypto.getRandomValues(new Uint8Array(bytes)))}`;
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function pkceChallenge(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
}

const keys = new Map<string, Promise<CryptoKey>>();

function key(appKey: string): Promise<CryptoKey> {
  let k = keys.get(appKey);
  if (!k) {
    const raw = fromB64url(appKey);
    if (raw.length !== 32) throw new Error("APP_KEY must be 32 random bytes, base64url encoded.");
    k = crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
    keys.set(appKey, k);
  }
  return k;
}

/** AES-GCM with a random nonce. `purpose` is bound as associated data, so values can't be swapped. */
export async function seal(appKey: string, purpose: string, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(purpose) },
    await key(appKey),
    enc.encode(plain),
  );
  return `v1.${b64url(iv)}.${b64url(new Uint8Array(data))}`;
}

export async function open(appKey: string, purpose: string, sealed: string): Promise<string> {
  const [v, iv, data] = sealed.split(".");
  if (v !== "v1" || !iv || !data) throw new Error("unreadable sealed value");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64url(iv), additionalData: enc.encode(purpose) },
    await key(appKey),
    fromB64url(data),
  );
  return dec.decode(plain);
}

/** Constant-time comparison for equal-length strings. */
export function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
