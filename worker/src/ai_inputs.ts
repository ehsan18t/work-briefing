// Offline boundary: construct this scope from Worker-authoritative records, never from a runner request.
import type { AiStage } from "../../shared/ai.ts";

const FORMAT = "wb-ai-work/v1";
const PART_BYTES = 8192;
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_CONTEXT = 8;
const CLASSES = ["mail", "chat", "calendar", "transcripts", "notes", "history"] as const;
export const RECIPES = {
  transcript_extraction: "transcript.extract:v1",
  task_note_extraction: "task-note.extract:v1",
  evidence_review: "evidence.review:v1",
} as const satisfies Record<AiStage, string>;

type DataClass = (typeof CLASSES)[number];
export type PartRef = {
  source_kind: string;
  source_id: string;
  source_revision: string;
  plan_id: string;
  unit_id: string;
  ordinal: number;
  start_byte: number;
  end_byte: number;
};
export type InputRequest = { stage: AiStage; primary: PartRef; context: PartRef[] };
export type InputScope = {
  workspace_id: string;
  project_id: string;
  stage: AiStage;
  // These are exact Worker-reviewed ranges, including required dependencies; the runner cannot downgrade them.
  primary: PartRef;
  context: { ref: PartRef; required: boolean }[];
  allowed_classes: readonly DataClass[];
};
export type SourceRecord = {
  workspace_id: string;
  project_id: string;
  source_kind: string;
  source_id: string;
  source_revision: string;
  // True only for committed, fully attributable content, including *all* constituent data classes.
  verified: boolean;
  classes: readonly DataClass[];
  text: string;
};
export interface InputSnapshot {
  // One authoritative read snapshot; do NOT filter out collisions by project, revision, or class.
  // Return at most two candidates for the unique workspace/kind/id; missing or ambiguous is not verified.
  readCurrent(workspace: string, kind: string, id: string): Promise<readonly SourceRecord[]>;
}
export type Evidence = {
  alias: string;
  ref: PartRef;
  workspace_id: string;
  project_id: string;
  classes: readonly DataClass[];
};
type Resolved = { evidence: Evidence; text: string };
type Skip = { alias: string; reason: "not_requested" | "unverified" };
type Result =
  | { status: "ready"; primary: Resolved; context: Resolved[]; omitted: Skip[] }
  | { status: "pending"; reason: "invalid_request" | "unverified_required" };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const fields = [
  "source_kind",
  "source_id",
  "source_revision",
  "plan_id",
  "unit_id",
  "ordinal",
  "start_byte",
  "end_byte",
] as const;
function shape(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));
}
function label(x: unknown): x is string {
  return typeof x === "string" && x.length <= 512 && x.isWellFormed() && x.trim().length > 0;
}
function digest(x: unknown): x is string {
  return typeof x === "string" && x.length === 64 && /^[a-f0-9]+$/.test(x);
}
function natural(x: unknown): x is number {
  return typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
}
function ref(x: unknown): x is PartRef {
  return (
    shape(x, fields) &&
    label(x.source_kind) &&
    label(x.source_id) &&
    label(x.source_revision) &&
    digest(x.plan_id) &&
    digest(x.unit_id) &&
    natural(x.ordinal) &&
    natural(x.start_byte) &&
    natural(x.end_byte) &&
    x.end_byte > x.start_byte &&
    x.end_byte - x.start_byte <= PART_BYTES &&
    x.end_byte <= MAX_SOURCE_BYTES
  );
}
function sourceIdentity(x: PartRef): string {
  return JSON.stringify([x.source_kind, x.source_id]);
}
function partIdentity(x: PartRef): string {
  return JSON.stringify([x.source_kind, x.source_id, x.ordinal]);
}
function same(x: PartRef, y: PartRef): boolean {
  return fields.every((f) => x[f] === y[f]);
}
function unambiguous(refs: PartRef[]): boolean {
  const sources = new Map<string, PartRef>();
  const parts = new Set<string>();
  for (const r of refs) {
    const source = sourceIdentity(r);
    const previous = sources.get(source);
    if (previous && (previous.source_revision !== r.source_revision || previous.plan_id !== r.plan_id)) return false;
    sources.set(source, r);
    const part = partIdentity(r);
    if (parts.has(part)) return false;
    parts.add(part);
  }
  return true;
}
function knownClasses(xs: readonly DataClass[]): boolean {
  return (
    Array.isArray(xs) &&
    xs.length > 0 &&
    xs.length <= CLASSES.length &&
    Array.from(xs).every((x) => CLASSES.includes(x)) &&
    new Set(xs).size === xs.length
  );
}
async function hash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
async function tupleHash(xs: (string | number)[]): Promise<string> {
  return hash(encoder.encode(JSON.stringify(xs)));
}

// Verify against the Python frozen manifest, not merely an in-bounds or caller-hashed substring.
async function exactPart(scope: InputScope, r: PartRef, text: string): Promise<string | null> {
  if (typeof text !== "string" || text.length > MAX_SOURCE_BYTES || !text.isWellFormed()) return null;
  const bytes = encoder.encode(text);
  if (bytes.length > MAX_SOURCE_BYTES || r.end_byte > bytes.length) return null;
  const plan = await tupleHash([
    FORMAT,
    scope.workspace_id,
    r.source_kind,
    r.source_id,
    r.source_revision,
    RECIPES[scope.stage],
    await hash(bytes),
  ]);
  if (r.plan_id !== plan) return null;
  let start = 0;
  for (let ordinal = 0; start < bytes.length; ordinal++) {
    let end = Math.min(start + PART_BYTES, bytes.length);
    if (end < bytes.length) {
      let nl = end - 1;
      const halfway = start + PART_BYTES / 2;
      while (nl >= halfway && bytes[nl] !== 10) nl--;
      if (nl >= halfway) end = nl + 1;
      else {
        while (((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
        if (bytes[end - 1] === 13 && bytes[end] === 10) end--;
      }
    }
    if (ordinal === r.ordinal) {
      if (
        start !== r.start_byte ||
        end !== r.end_byte ||
        r.unit_id !== (await tupleHash([FORMAT, plan, ordinal, start, end]))
      )
        return null;
      return decoder.decode(bytes.subarray(start, end));
    }
    start = end;
  }
  return null;
}

async function loadPart(db: InputSnapshot, scope: InputScope, r: PartRef, alias: string): Promise<Resolved | null> {
  try {
    const rows = await db.readCurrent(scope.workspace_id, r.source_kind, r.source_id);
    const row = rows[0];
    if (
      rows.length !== 1 ||
      !row ||
      row.verified !== true ||
      row.workspace_id !== scope.workspace_id ||
      row.project_id !== scope.project_id ||
      row.source_kind !== r.source_kind ||
      row.source_id !== r.source_id ||
      row.source_revision !== r.source_revision ||
      !knownClasses(row.classes) ||
      !row.classes.every((c) => scope.allowed_classes.includes(c))
    )
      return null;
    const text = await exactPart(scope, r, row.text);
    return text === null
      ? null
      : {
          evidence: {
            alias,
            ref: { ...r },
            workspace_id: scope.workspace_id,
            project_id: scope.project_id,
            classes: [...row.classes],
          },
          text,
        };
  } catch {
    return null;
  } // Storage/provider errors may contain private contents. Do not log or pass them through.
}

export async function resolveInputs(db: InputSnapshot, scope: InputScope, raw: unknown): Promise<Result> {
  const invalid = { status: "pending", reason: "invalid_request" } as const;
  const missing = { status: "pending", reason: "unverified_required" } as const;
  if (
    !label(scope.workspace_id) ||
    !label(scope.project_id) ||
    !Object.hasOwn(RECIPES, scope.stage) ||
    !knownClasses(scope.allowed_classes) ||
    !ref(scope.primary) ||
    !Array.isArray(scope.context) ||
    scope.context.length > MAX_CONTEXT ||
    !Array.from(scope.context).every((x) => x && typeof x.required === "boolean" && ref(x.ref)) ||
    !unambiguous([scope.primary, ...scope.context.map((x) => x.ref)])
  )
    return invalid;
  if (
    !shape(raw, ["stage", "primary", "context"]) ||
    raw.stage !== scope.stage ||
    !ref(raw.primary) ||
    !same(raw.primary, scope.primary) ||
    !Array.isArray(raw.context) ||
    raw.context.length > MAX_CONTEXT ||
    !Array.from(raw.context).every(ref) ||
    !unambiguous([raw.primary, ...raw.context])
  )
    return invalid;
  const requested = new Map(raw.context.map((r: PartRef) => [partIdentity(r), r]));
  if ([...requested.keys()].some((k) => !scope.context.some((x) => partIdentity(x.ref) === k))) return invalid;
  // Match exact required references before reading any source bytes.
  for (const entry of scope.context) {
    const asked = requested.get(partIdentity(entry.ref));
    if (entry.required && (!asked || !same(asked, entry.ref))) return missing;
  }
  const primary = await loadPart(db, scope, scope.primary, "s1");
  if (!primary) return missing;
  const context: Resolved[] = [];
  const omitted: Skip[] = [];
  for (const [i, entry] of scope.context.entries()) {
    const alias = `c${i + 1}`;
    const asked = requested.get(partIdentity(entry.ref));
    const found = asked && same(asked, entry.ref) ? await loadPart(db, scope, entry.ref, alias) : null;
    if (found) context.push(found);
    else if (entry.required) return missing;
    else omitted.push({ alias, reason: asked ? "unverified" : "not_requested" });
  }
  return { status: "ready", primary, context, omitted };
}
