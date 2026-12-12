// Settings validation with the shared schema. Mirrors jobs/settings.py, which validates again.
import schema from "../../schema/settings.json" with { type: "json" };

import type { Settings } from "../../shared/types.ts";

export type { Settings };

type Rule = {
  type: string;
  min?: number;
  max?: number;
  itemMax?: number;
  format?: string;
  item?: Record<string, Rule>;
};

export const DEFAULTS = schema.defaults as Settings;
const RULES = schema.rules as Record<string, Rule>;
const THINKING = new Set(["minimal", "low", "medium", "high"]);
const STEPS = ["transcript", "briefing"] as const;
const NAME = /^[A-Za-z0-9_.-]{1,40}$/;

export const GOOGLE_SCOPES: Record<string, string[]> = {
  gmail: ["https://www.googleapis.com/auth/gmail.readonly"],
  calendar: ["https://www.googleapis.com/auth/calendar.readonly"],
  chat: [
    "https://www.googleapis.com/auth/chat.spaces.readonly",
    "https://www.googleapis.com/auth/chat.messages.readonly",
  ],
  drive_transcripts: [
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/documents.readonly",
  ],
};

export class SettingsError extends Error {}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function int(v: unknown, r: Rule, at: string): number {
  if (typeof v !== "number" || !Number.isInteger(v)) throw new SettingsError(`${at} must be a whole number.`);
  if (v < (r.min ?? v) || v > (r.max ?? v)) throw new SettingsError(`${at} must be between ${r.min} and ${r.max}.`);
  return v;
}

const IANA_TZ = /^(UTC|GMT|[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*)+)$/;
const VALID_ETC_TZ = /^Etc\/(UTC|UCT|GMT([+-](1[0-4]|[0-9]))?|Greenwich|Universal|Zulu)$/;
const VALID_US_TZ =
  /^US\/(Alaska|Aleutian|Arizona|Central|East-Indiana|Eastern|Hawaii|Indiana-Starke|Michigan|Mountain|Pacific|Samoa)$/;

const PRIMARY_ZONES = new Set(Intl.supportedValuesOf("timeZone"));

function normalizeTimezone(tz: string): string | null {
  if (!IANA_TZ.test(tz)) return null;
  let canonical: string;
  try {
    canonical = new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  if (tz === "UTC" || tz === "GMT") return tz;
  const lower = tz.toLowerCase();
  if (lower.startsWith("etc/")) return VALID_ETC_TZ.test(tz) ? tz : null;
  if (lower.startsWith("us/")) return VALID_US_TZ.test(tz) ? tz : null;
  if (canonical !== tz && canonical.toLowerCase() === lower) return null;
  // Intl accepts aliases case-insensitively and even ICU-only names such as SystemV/EST5.
  // Save the primary identifier for Python's case-sensitive ZoneInfo.
  return PRIMARY_ZONES.has(canonical) ? canonical : null;
}

function text(v: unknown, r: Rule, at: string): string {
  if (typeof v !== "string") throw new SettingsError(`${at} must be text.`);
  const s = v.trim();
  if (s.length < (r.min ?? 0)) {
    throw new SettingsError(s.length === 0 ? `${at} is required.` : `${at} must be at least ${r.min} characters.`);
  }
  if (s.length > (r.max ?? 10_000)) throw new SettingsError(`${at} is longer than ${r.max} characters.`);
  if (s && r.format === "email" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s))
    throw new SettingsError(`${at} is not an email address.`);
  if (s && r.format === "repo") {
    const [owner, name, ...extra] = s.split("/");
    if (
      extra.length ||
      !owner ||
      !name ||
      owner === "." ||
      owner === ".." ||
      name === "." ||
      name === ".." ||
      !/^[A-Za-z0-9_.-]+$/.test(owner) ||
      !/^[A-Za-z0-9_.-]+$/.test(name)
    ) {
      throw new SettingsError(`${at} must look like owner/repo.`);
    }
  }
  if (s && r.format === "https" && !/^https:\/\/[^\s/]+(\/\S*)?$/.test(s))
    throw new SettingsError(`${at} must be an https:// address.`);
  if (s && r.format === "hhmm" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(s))
    throw new SettingsError(`${at} must be a 24-hour time as HH:MM (e.g. 09:00).`);
  if (r.format === "timezone") {
    const timezone = normalizeTimezone(s);
    if (!timezone) throw new SettingsError(`${at}: '${s}' is not a known timezone.`);
    return timezone;
  }
  if (at === "money.currency") {
    const upper = s.toUpperCase();
    if (!/^[A-Z]{3}$/.test(upper)) throw new SettingsError(`${at} must be a 3-letter currency code (e.g. BDT, USD).`);
    return upper;
  }
  return s;
}

function integers(v: unknown, r: Rule, at: string): number[] {
  if (!Array.isArray(v)) throw new SettingsError(`${at} must be a list.`);
  if (v.length > (r.max ?? 50)) throw new SettingsError(`${at} has more than ${r.max} entries.`);
  const itemRule: Rule = { type: "integer", min: r.min ?? 0, max: r.itemMax ?? 1000 };
  const nums = v.map((x, i) => int(x, itemRule, `${at}[${i}]`));
  return [...new Set(nums)].sort((a, b) => b - a);
}

function strings(v: unknown, r: Rule, at: string): string[] {
  if (!Array.isArray(v)) throw new SettingsError(`${at} must be a list.`);
  if (v.length > (r.max ?? 1000)) throw new SettingsError(`${at} has more than ${r.max} entries.`);
  return v
    .map((x, i) =>
      text(x, { type: "string", max: r.itemMax ?? 500, ...(r.format ? { format: r.format } : {}) }, `${at}[${i}]`),
    )
    .filter(Boolean);
}

function itemField(v: unknown, r: Rule, at: string): unknown {
  if (r.type === "strings") return strings(v ?? [], r, at);
  if (r.type === "boolean") {
    if (v === undefined) return false;
    if (typeof v !== "boolean") throw new SettingsError(`${at} must be true or false.`);
    return v;
  }
  if (r.type === "integer") return int(v, r, at);
  return text(v ?? "", r, at);
}

function stringMap(v: unknown, r: Rule, at: string): Record<string, string> {
  if (!isObj(v)) throw new SettingsError(`${at} must be a mapping.`);
  const entries = Object.entries(v);
  if (entries.length > (r.max ?? 1000)) throw new SettingsError(`${at} has more than ${r.max} entries.`);
  const lim = { type: "string", max: r.itemMax ?? 500 };
  return Object.fromEntries(entries.map(([k, x]) => [text(k, lim, at), text(x, lim, `${at}.${k}`)]));
}

type Model = {
  id: string;
  thinking: Record<string, string>;
  limits: { rpm: number; tpm: number; rpd: number };
  chunk: { input_tokens: number; output_tokens: number };
};

const BANNED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function models(v: unknown, at: string, dropUnknown = false): Record<string, Model> {
  if (!isObj(v) || Object.keys(v).length === 0) throw new SettingsError(`${at} must define at least one model.`);
  if (Object.keys(v).length > 20) throw new SettingsError(`${at} has more than 20 models.`);
  const entries: [string, Model][] = [];
  const big = { type: "integer", min: 1, max: 100_000_000 };
  for (const [name, raw] of Object.entries(v)) {
    const m = `${at}.${name}`;
    if (!NAME.test(name) || BANNED_KEYS.has(name))
      throw new SettingsError(`${m}: model names use letters, digits, '-', '_' or '.'.`);
    if (!isObj(raw)) throw new SettingsError(`${m} must be a mapping.`);
    const unknown = Object.keys(raw).filter((k) => !["id", "thinking", "limits", "chunk"].includes(k));
    if (!dropUnknown && unknown.length)
      throw new SettingsError(`${m} has unknown field(s): ${unknown.sort().join(", ")}.`);
    const id = text(raw.id ?? "", { type: "string", min: 1, max: 100 }, `${m}.id`);
    const thinking = raw.thinking ?? {};
    if (!isObj(thinking) || Object.keys(thinking).some((k) => !(STEPS as readonly string[]).includes(k)))
      throw new SettingsError(`${m}.thinking may only set transcript and briefing.`);
    for (const [step, level] of Object.entries(thinking)) {
      if (typeof level !== "string" || !THINKING.has(level))
        throw new SettingsError(`${m}.thinking.${step} must be one of high, low, medium, minimal.`);
    }
    const limits = isObj(raw.limits) ? raw.limits : {};
    const chunk = isObj(raw.chunk) ? raw.chunk : {};
    const lim = {
      rpm: int(limits.rpm, big, `${m}.limits.rpm`),
      tpm: int(limits.tpm, big, `${m}.limits.tpm`),
      rpd: int(limits.rpd, big, `${m}.limits.rpd`),
    };
    const chk = {
      input_tokens: int(chunk.input_tokens, big, `${m}.chunk.input_tokens`),
      output_tokens: int(chunk.output_tokens, big, `${m}.chunk.output_tokens`),
    };
    if (chk.input_tokens + chk.output_tokens > lim.tpm * 0.8)
      throw new SettingsError(`${m}.chunk: input_tokens + output_tokens must stay under 80% of limits.tpm.`);
    entries.push([name, { id, thinking: thinking as Record<string, string>, limits: lim, chunk: chk }]);
  }
  return Object.fromEntries(entries);
}

function profiles(v: unknown, known: Record<string, Model>, at: string): Record<string, Record<string, string>> {
  if (!isObj(v) || Object.keys(v).length === 0) throw new SettingsError(`${at} must define at least one profile.`);
  const entries: [string, Record<string, string>][] = [];
  for (const [name, raw] of Object.entries(v)) {
    const p = `${at}.${name}`;
    if (!NAME.test(name) || BANNED_KEYS.has(name))
      throw new SettingsError(`${p}: profile names use letters, digits, '-', '_' or '.'.`);
    if (!isObj(raw) || Object.keys(raw).sort().join() !== "briefing,transcript")
      throw new SettingsError(`${p} must name a model for transcript and briefing.`);
    for (const step of STEPS) {
      const model = raw[step];
      if (typeof model !== "string" || !Object.hasOwn(known, model))
        throw new SettingsError(`${p}.${step}: model '${String(model)}' is not defined.`);
    }
    entries.push([name, { transcript: String(raw.transcript), briefing: String(raw.briefing) }]);
  }
  return Object.fromEntries(entries);
}

function walk(
  v: unknown,
  defaults: unknown,
  path: string,
  ctx: { models: Record<string, Model>; dropUnknown: boolean },
): unknown {
  const r = RULES[path];
  if (!r) {
    if (!isObj(defaults) || !isObj(v)) throw new SettingsError(`${path || "settings"} must be a mapping.`);
    const unknown = Object.keys(v).filter((k) => !Object.hasOwn(defaults, k));
    if (!ctx.dropUnknown && unknown.length)
      throw new SettingsError(`Unknown setting(s): ${unknown.map((k) => (path ? `${path}.${k}` : k)).join(", ")}.`);
    const out: Record<string, unknown> = {};
    const order = Object.keys(defaults).sort((a, b) => Number(a !== "models") - Number(b !== "models"));
    for (const k of order) {
      out[k] = walk(
        Object.hasOwn(v, k) ? v[k] : structuredClone(defaults[k]),
        defaults[k],
        path ? `${path}.${k}` : k,
        ctx,
      );
    }
    return Object.fromEntries(Object.keys(defaults).map((k) => [k, out[k]]));
  }
  switch (r.type) {
    case "boolean":
      if (typeof v !== "boolean") throw new SettingsError(`${path} must be true or false.`);
      return v;
    case "integer":
      return int(v, r, path);
    case "string":
      return text(v, r, path);
    case "strings":
      return strings(v, r, path);
    case "integers":
      return integers(v, r, path);
    case "stringMap":
      return stringMap(v, r, path);
    case "list": {
      if (!Array.isArray(v)) throw new SettingsError(`${path} must be a list.`);
      if (v.length > (r.max ?? 1000)) throw new SettingsError(`${path} has more than ${r.max} entries.`);
      const item = r.item ?? {};
      return v.map((x, i) => {
        if (!isObj(x) || (!ctx.dropUnknown && Object.keys(x).some((k) => !Object.hasOwn(item, k))))
          throw new SettingsError(`${path}[${i}] must only have: ${Object.keys(item).join(", ")}.`);
        return Object.fromEntries(
          Object.entries(item).map(([k, rule]) => [k, itemField(x[k], rule, `${path}[${i}].${k}`)]),
        );
      });
    }
    case "models":
      ctx.models = models(v, path, ctx.dropUnknown);
      return ctx.models;
    case "profiles":
      return profiles(v, ctx.models, path);
    default:
      throw new SettingsError(`${path}: unknown rule type.`);
  }
}

export function validate(input: unknown, opts?: { dropUnknown?: boolean }): Settings {
  const clean = walk(input ?? {}, DEFAULTS, "", { models: {}, dropUnknown: opts?.dropUnknown === true }) as Settings;
  if (!Object.hasOwn(clean.llm.profiles, clean.llm.profile))
    throw new SettingsError(`llm.profile: '${clean.llm.profile}' is not one of llm.profiles.`);
  return clean;
}

export function googleScopes(s: Settings): string[] {
  const enabled: Record<string, boolean> = {
    gmail: s.gmail.enabled,
    calendar: s.calendar.enabled,
    chat: s.chat.enabled,
    drive_transcripts: s.drive_transcripts.enabled,
  };
  return Object.entries(GOOGLE_SCOPES).flatMap(([k, v]) => (enabled[k] ? v : []));
}
