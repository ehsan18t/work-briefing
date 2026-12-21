// Trusted Worker-only input boundary. inspect exposes metadata, never the prompt. render rereads
// committed bytes against the SAME approved manifest. Neither result grants a lease or permission
// to call any provider: recheck destination/terms/consent/revocation at the final reservation.
import type { PartRef } from "./ai_inputs.ts";
import template from "./ai_transcript_template.json" with { type: "json" };
import { sha256 } from "./crypto.ts";
import type { Db } from "./db.ts";
import { validate } from "./settings.ts";

const RECIPE = "transcript.extract.legacy-yaml:v1" as const;
const STAGE = "transcript_extraction" as const;
const FORMAT = "wb-ai-work/v1";
const PART = 8192;
const SETTINGS = 512 * 1024;
const CLASSES = [
  "transcripts",
  "identity",
  "project_vocabulary",
  "mail",
  "chat",
  "calendar",
  "notes",
  "history",
] as const;
type Material = (typeof CLASSES)[number];
type Who = { ownerId: string; workspaceId: string; sourceId: string };
type OneWork = { stage: typeof STAGE; primary: PartRef; context: [] };
export type TranscriptManifest = Who & {
  recipe: typeof RECIPE;
  work: OneWork;
  metadataRevision: string;
  messageSha256: string;
  settingsVersion: number;
  requiredClasses: Material[];
};
/** Resolve only Worker-authoritative, independently committed attestations covering ALL source and
 * profile/project data and their allowed tenant. Never derive these digests from the same mutable
 * workspace rows at read time, a job's parameters, or a database token held by a legacy runner.
 * A missing/stale/ambiguous/unattributable source/metadata record or a cross-project disclosure is null.
 * No implementation is selected by default. The renderer does not mint verified provenance. */
export type TranscriptAuthority = (who: Readonly<Who>) => Promise<
  | (Who & {
      sourceRevision: string;
      bodySha256: string;
      titleSha256: string;
      settingsSha256: string;
      settingsVersion: number;
      inheritedClasses: readonly Material[];
      db: Pick<Db, "all">;
    })
  | null
>;
const sql = `SELECT t.file_id,t.title,t.modified_time,t.raw_markdown,s.version,s.data_json
  FROM transcripts t JOIN settings s ON s.id=1
  WHERE t.file_id=? AND t.status='pending_extraction' AND t.extracted_yaml IS NULL AND t.exported_batch_id IS NULL
  AND NOT EXISTS(SELECT 1 FROM sync_state WHERE key='transcript_parts:' || t.file_id)
  AND typeof(t.raw_markdown)='text' AND length(CAST(t.raw_markdown AS BLOB)) BETWEEN 1 AND ?
  AND typeof(t.title)='text' AND length(CAST(t.title AS BLOB)) BETWEEN 1 AND 2048
  AND typeof(t.modified_time)='text' AND length(CAST(t.modified_time AS BLOB)) BETWEEN 1 AND 128
  AND typeof(s.data_json)='text' AND length(CAST(s.data_json AS BLOB)) BETWEEN 1 AND ? LIMIT 2`;
const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s).byteLength;
function record(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function shape(v: unknown, keys: readonly string[]): v is Record<string, unknown> {
  return record(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}
function scalar(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length <= max && v.isWellFormed();
}
function nonblank(v: string) {
  return v.trim().length > 0 && Array.from(v).some((c) => c.trim() && ![28, 29, 30, 31, 133].includes(c.charCodeAt(0)));
}
function label(v: unknown, max = 512): v is string {
  return scalar(v, max) && nonblank(v);
}
function who(v: unknown): v is Who {
  return (
    shape(v, ["ownerId", "workspaceId", "sourceId"]) && label(v.ownerId) && label(v.workspaceId) && label(v.sourceId)
  );
}
function day(y: number, m: number, d: number) {
  if (y < 1000 || y >= 9999) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date : null;
}
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
function meetingDate(title: string, rev: string, zone: string) {
  // Python accepts Unicode decimal dates. Don't guess their conversion in JS.
  const stamp = title.match(/(\p{Nd}{4})\/(\p{Nd}{2})\/(\p{Nd}{2})/u);
  if (stamp) return day(Number(stamp[1]), Number(stamp[2]), Number(stamp[3]));
  // Conservative ISO subset: reject JS rollover/implied local timezone or unrecognised formats.
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|z|[+-]\d{2}:\d{2})?$/.exec(rev);
  if (
    !m ||
    m[0] !== rev ||
    !day(Number(m[1]), Number(m[2]), Number(m[3])) ||
    Number(m[4]) > 23 ||
    Number(m[5]) > 59 ||
    Number(m[6]) > 59
  )
    return null;
  const offset = m[8]?.toUpperCase() ?? "Z";
  if (offset !== "Z" && (Number(offset.slice(1, 3)) > 23 || Number(offset.slice(4)) > 59)) return null;
  const date = new Date(
    `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${(m[7] ?? "").padEnd(3, "0").slice(0, 3)}${offset}`,
  );
  const parts = new Intl.DateTimeFormat("en-US", {
    calendar: "gregory",
    numberingSystem: "latn",
    timeZone: zone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(date);
  const num = (k: string) => Number(parts.find((p) => p.type === k)?.value);
  return day(num("year"), num("month"), num("day"));
}
function sameWork(v: unknown, w: OneWork) {
  return (
    shape(v, ["stage", "primary", "context"]) &&
    v.stage === STAGE &&
    Array.isArray(v.context) &&
    v.context.length === 0 &&
    samePart(v.primary, w.primary)
  );
}
function samePart(v: unknown, p: PartRef) {
  return shape(v, Object.keys(p)) && (Object.keys(p) as (keyof PartRef)[]).every((k) => v[k] === p[k]);
}
function sameManifest(a: TranscriptManifest, b: TranscriptManifest) {
  return (
    a.ownerId === b.ownerId &&
    a.workspaceId === b.workspaceId &&
    a.sourceId === b.sourceId &&
    a.recipe === b.recipe &&
    a.settingsVersion === b.settingsVersion &&
    a.messageSha256 === b.messageSha256 &&
    a.metadataRevision === b.metadataRevision &&
    sameWork(a.work, b.work) &&
    Array.isArray(a.requiredClasses) &&
    a.requiredClasses.length === b.requiredClasses.length &&
    b.requiredClasses.every((cls, i) => a.requiredClasses[i] === cls)
  );
}
const hashTuple = (xs: (string | number)[]) => sha256(JSON.stringify(xs));
const textTemplate = template.join("\n");

function integerSettingsLexemes(json: string): boolean {
  // Call only after JSON.parse succeeds and the existing size bound has been checked.
  // JavaScript collapses 7.0 and 7e0 into 7, while Python validates the original
  // JSON numbers as floats and rejects them in integer settings. Skip complete
  // quoted strings (including keys and escapes); inspect only actual number tokens.
  for (const [token] of json.matchAll(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token && token[0] !== '"' && /[.eE]/.test(token)) return false;
  }
  return true;
}
async function resolve(authority: TranscriptAuthority, id: Who) {
  try {
    if (!who(id)) return null;
    // Copy strings, not the caller's mutable object.
    const key = { ...id };
    const att = await authority({ ...key });
    if (
      !att ||
      att.ownerId !== key.ownerId ||
      att.workspaceId !== key.workspaceId ||
      att.sourceId !== key.sourceId ||
      !label(att.sourceRevision, 128) ||
      !Number.isSafeInteger(att.settingsVersion) ||
      att.settingsVersion < 1 ||
      !Array.isArray(att.inheritedClasses) ||
      att.inheritedClasses.length === 0 ||
      att.inheritedClasses.length > CLASSES.length ||
      new Set(att.inheritedClasses).size !== att.inheritedClasses.length ||
      !Array.from(att.inheritedClasses).every((s) => CLASSES.includes(s)) ||
      !att.inheritedClasses.includes("transcripts")
    )
      return null;
    const requiredClasses = CLASSES.filter(
      (s) => s === "identity" || s === "project_vocabulary" || att.inheritedClasses.includes(s),
    );
    const rows = await att.db.all(sql, [key.sourceId, PART, SETTINGS]);
    const r = rows[0];
    if (
      rows.length !== 1 ||
      !r ||
      r.file_id !== key.sourceId ||
      r.version !== att.settingsVersion ||
      r.modified_time !== att.sourceRevision ||
      !label(r.title, 2048) ||
      bytes(r.title) > 2048 ||
      !label(r.raw_markdown, PART) ||
      bytes(r.raw_markdown) > PART ||
      !scalar(r.data_json, SETTINGS) ||
      bytes(r.data_json) > SETTINGS
    )
      return null;
    const [raw, title, settingsHash] = await Promise.all([
      sha256(r.raw_markdown),
      sha256(r.title),
      sha256(r.data_json),
    ]);
    if (raw !== att.bodySha256 || title !== att.titleSha256 || settingsHash !== att.settingsSha256) return null;
    const parsed: unknown = JSON.parse(r.data_json);
    if (!record(parsed) || !integerSettingsLexemes(r.data_json)) return null;
    // JS and Python strip different exotic whitespace; lone surrogates and these characters in
    // prompt settings are not in the supported subset. Do not silently change canonical content.
    const profile = JSON.stringify([parsed.user, parsed.projects]);
    if (
      [133, 65279].some((cp) => profile.includes(String.fromCharCode(cp))) ||
      /\\u(?:00(?:1[c-f]|85)|feff|d[89a-f][0-9a-f]{2})/iu.test(profile)
    )
      return null;
    const s = validate(parsed, { dropUnknown: true });
    // ICU may recognize a case-insensitive historical alias that Python ZoneInfo
    // rejects. Permit only stored spelling already canonical for this Worker.
    // Missing timezone is the existing shared UTC default.
    if (record(parsed.user) && Object.hasOwn(parsed.user, "timezone")) {
      const supplied = parsed.user.timezone;
      if (typeof supplied !== "string" || supplied.trim() !== s.user.timezone) return null;
    }
    const date = meetingDate(r.title, att.sourceRevision, s.user.timezone);
    if (!date) return null;
    const dates = Array.from({ length: 15 }, (_, i) => new Date(date.getTime() + i * 86400000));
    const parts: Record<string, string> = {
      user_name: s.user.name,
      user_email: s.user.email,
      user_aliases: s.user.aliases.join(", "),
      projects: s.projects.length
        ? s.projects
            .map(
              (p) =>
                `- ${p.name}${p.shorthand ? ` (${p.shorthand})` : ""}${p.keywords.length ? `: ${p.keywords.join(", ")}` : ""}`,
            )
            .join("\n")
        : "(none configured)",
      file_id: key.sourceId,
      title: r.title,
      meeting_day: `${weekdays[date.getUTCDay()]} ${date.toISOString().slice(0, 10)}`,
      days: dates.map((d) => `${weekdays[d.getUTCDay()]?.slice(0, 3)} ${d.toISOString().slice(0, 10)}`).join(", "),
    };
    const content = `${textTemplate.replace(/\{([a-z_]+)\}/g, (_, k: string) => {
      if (!Object.hasOwn(parts, k)) throw Error();
      return parts[k] as string;
    })}\n${r.raw_markdown}\n`;
    const messages = [{ role: "user" as const, content }];
    const wire = JSON.stringify(messages);
    const size = bytes(wire);
    if (size > 32768) return null;
    const plan_id = await hashTuple([
      FORMAT,
      key.workspaceId,
      "transcript",
      key.sourceId,
      att.sourceRevision,
      RECIPE,
      raw,
    ]);
    const end = bytes(r.raw_markdown);
    const primary: PartRef = {
      source_kind: "transcript",
      source_id: key.sourceId,
      source_revision: att.sourceRevision,
      plan_id,
      unit_id: await hashTuple([FORMAT, plan_id, 0, 0, end]),
      ordinal: 0,
      start_byte: 0,
      end_byte: end,
    };
    const manifest: TranscriptManifest = {
      ...key,
      recipe: RECIPE,
      work: { stage: STAGE, primary, context: [] },
      metadataRevision: await hashTuple([
        "wb-transcript-metadata/v1",
        key.workspaceId,
        key.sourceId,
        title,
        att.settingsVersion,
        settingsHash,
      ]),
      messageSha256: await sha256(wire),
      settingsVersion: att.settingsVersion,
      requiredClasses,
    };
    return { manifest, messages, messageBytes: size };
  } catch {
    return null;
  }
}
export async function inspectHostedTranscript(
  authority: TranscriptAuthority,
  id: Who,
): Promise<TranscriptManifest | null> {
  return (await resolve(authority, id))?.manifest ?? null;
}
/** Expected manifest is the independently retrieved, frozen Worker-owned consent/intent. Never
 * construct it from an execute request. Return null for unknown/stale/mismatched inputs. */
export async function renderHostedTranscript(
  authority: TranscriptAuthority,
  expected: TranscriptManifest,
  requested: unknown,
) {
  try {
    if (!sameWork(requested, expected.work)) return null;
    const r = await resolve(authority, {
      ownerId: expected.ownerId,
      workspaceId: expected.workspaceId,
      sourceId: expected.sourceId,
    });
    if (!r || !sameManifest(expected, r.manifest) || !sameWork(requested, r.manifest.work)) return null;
    return { ...r, evidence: [{ alias: "s1" as const, part: r.manifest.work.primary }] };
  } catch {
    return null;
  }
}

// One independent reread of exact committed bytes. The requested references are used only
// for equality, not to construct a manifest/source. Frozen proof comes from consumed intent.
export async function renderFrozenHostedTranscript(
  authority: TranscriptAuthority,
  id: Who,
  expected: {
    sourceRevision: string;
    metadataRevision: string;
    messageSha256: string;
    requiredClasses: readonly unknown[];
  },
  requested: unknown,
) {
  const r = await resolve(authority, id);
  if (
    !r ||
    r.manifest.work.primary.source_revision !== expected.sourceRevision ||
    r.manifest.metadataRevision !== expected.metadataRevision ||
    r.manifest.messageSha256 !== expected.messageSha256 ||
    r.manifest.requiredClasses.length !== expected.requiredClasses.length ||
    !r.manifest.requiredClasses.every((c) => expected.requiredClasses.includes(c)) ||
    !sameWork(requested, r.manifest.work)
  )
    return null;
  return r;
}
