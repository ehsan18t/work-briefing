// Event-aware Pre-Meeting Briefs & Live Overlay:
// - Reads cached reschedule-proof briefs from `meeting_briefs` (event_key -> canonical series_key).
// - Overlays live work/non-RSVP status, newly completed series tasks, post-refresh deltas, and live description refs.
// - Falls back with strictly bounded hard-edge queries (Edges 1-4) on cache miss or pre-0019 workspaces.
// - Exposes single-subrequest `getMeetingBriefForAlert` for Telegram pre-meeting reminders.

import type {
  MeetingContextBundle,
  MeetingMemory,
  MeetingPrepBullet,
  MeetingTaskReason,
  NoteType,
  NoteView,
  PersonalNoteView,
  ProjectConfig,
  SeriesDoc,
  TaskView,
} from "../../shared/types.ts";
import { baseSeriesId, canonicalSeriesKey, normalizeMeetingTitle, noteTab } from "./agenda_notes.ts";
import {
  attachNoteTabs,
  type Concept,
  conceptMatches,
  isRsvpTask,
  MEETING_TYPE_WORDS,
  matchConcepts,
  parseMeetingYaml,
  queryConcepts,
  tokenize,
} from "./context.ts";
import { type Db, type Row, type Stmt, str } from "./db.ts";
import { CURRENT_CALENDAR } from "./google.ts";
import { HttpError } from "./http.ts";
import { noteView } from "./personal_notes.ts";
import { compareSort, dayIn, parseIso, type RankTask, rankWithPlan } from "./ranking.ts";
import type { Settings } from "./settings.ts";
import { ACTIVE, view } from "./tasks.ts";

/** Hard guard preventing personal tasks and calendar RSVP nudges from ever leaking into meeting briefs. */
export const WORK_NON_RSVP_SQL =
  "COALESCE(scope, 'work') != 'personal' AND COALESCE(kind, '') <> 'rsvp' AND COALESCE(source_id, '') NOT LIKE 'rsvp:%'";

const BRIEF_LOOKUP_SQL = `SELECT brief_key, series_key, event_key, mode, brief_json, generated_at
FROM meeting_briefs
WHERE event_key = ? OR brief_key = ?
ORDER BY CASE WHEN event_key = ? THEN 0 ELSE 1 END
LIMIT 1`;

const DOC_ID = /^[\w-]+$/;
const ISO_DAY = /^\d{4}-\d\d-\d\d$/;
const TASK_ID_RE = /^T-\d+$/i;
const WAITING_ID_RE = /^W-\d+$/i;
const HONORIFIC_PREFIXES = new Set(["md", "dr", "mr", "ms", "mrs", "prof"]);
const EXTRA_GENERIC_MEETING_WORDS = new Set(["1on1", "1-1", "huddle", "chat"]);
const VALID_NOTE_TYPES = new Set<string>(["info", "announcement", "learning"]);
const HTML_DELIM_RE = /["'<>]/g;

const PR_URL_RE = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/gi;
const PR_QUALIFIED_RE = /(?<![\w./-])([\w.-]+\/[\w.-]+)#(\d+)\b/g;
const JIRA_KEY_PATTERN = "[A-Z][A-Z0-9]{1,9}-\\d+";
const JIRA_BARE_RE = new RegExp(`\\b${JIRA_KEY_PATTERN}\\b`, "g");
const JIRA_MENTION_RE = new RegExp(`(https?:\\/\\/[^\\s<>()]+)|\\b(${JIRA_KEY_PATTERN})\\b`, "gi");
const JIRA_LABEL_RE = new RegExp(`\\[(${JIRA_KEY_PATTERN})\\]\\($`);
const JIRA_BROWSE_PATH_RE = /^\/browse\/([A-Z][A-Z0-9_]*-\d+)\/?$/i;

type CalEventRow = {
  source_key: string;
  container: string;
  thread_id: string;
  base_series: string;
  item_timestamp: string;
  title: string;
  norm_title: string;
  day: string;
  utc_day: string;
  status: string;
  my_rsvp: string;
  attached_doc_ids: string[];
  attached_docs: string[];
};

type EvidenceEntry = {
  source: string;
  type: string;
  where: string;
  when: string;
  who: string;
  quote: string;
  why: string;
  calendar_series_id: string;
};

type CachedOpenTask = { id: string; edge: string; reason: string; quote?: string };
type CachedWaiting = { id: string; edge: string; reason: string };
type CachedDone = { id: string; reason: string };
type CachedNote = { id: string; edge: string };

type CachedBrief = {
  version: number;
  project: string;
  prev_occurrence_at: string;
  series_docs: SeriesDoc[];
  series_meeting_ids: string[];
  related_meeting_ids: string[];
  prep_bullets: MeetingPrepBullet[];
  open_tasks: CachedOpenTask[];
  waiting_on_others: CachedWaiting[];
  done_since_last: CachedDone[];
  notes: CachedNote[];
};

type SelfIdentity = {
  emails: Set<string>;
  fullNames: Set<string>;
  strippedNames: Set<string>;
  singleTokens: Set<string>;
};

type PersonDirectory = {
  namesByEmail: Map<string, Set<string>>;
  emailsByName: Map<string, Set<string>>;
  ambiguousFirstTokens: Set<string>;
};

type EventAttendees = {
  emails: Map<string, string>;
  fullNames: Map<string, string>;
  strippedNames: Map<string, string>;
  firstTokens: Map<string, { label: string; anySingleWord: boolean }>;
  otherCount: number;
  isLargeCall: boolean;
};

type ExtractedRefs = {
  prRefs: Set<string>;
  qualifiedJira: Set<string>;
  bareJira: Set<string>;
};

type WaitingItem = { id: string; title: string; who: string; due: string | null; link: string };

export type MeetingAlertEvent = {
  source_key: string;
  container?: string;
  thread_id?: string;
  payload_json?: string;
  payload?: Record<string, unknown>;
};

export type MeetingAlertBrief = {
  mode: "ai" | "deterministic" | "live";
  prep_bullets: MeetingPrepBullet[];
  open_tasks: { id: string; title: string; reason: string }[];
  waiting_on_others: { id: string; title: string; who: string; reason: string }[];
  latest_meeting: MeetingMemory | null;
};

function asText(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no such table|no such column/i.test(msg);
}

function escapeLike(s: string): string {
  return s.replace(/[\\_%]/g, "\\$&");
}

function parseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === "string" && x.length > 0);
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
}

function parseEvidenceEntries(raw: unknown): EvidenceEntry[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: EvidenceEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    out.push({
      source: asText(rec.source).trim(),
      type: asText(rec.type).trim(),
      where: (asText(rec.where) || asText(rec.title)).trim(),
      when: asText(rec.when).trim(),
      who: asText(rec.who).trim(),
      quote: (asText(rec.quote) || asText(rec.excerpt)).replace(/\s+/g, " ").trim(),
      why: asText(rec.why).replace(/\s+/g, " ").trim(),
      calendar_series_id: asText(rec.calendar_series_id).trim(),
    });
  }
  return out;
}

function parseCachedBrief(rawJson: string): CachedBrief | null {
  if (!rawJson.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return null;

  const seriesDocs: SeriesDoc[] = [];
  if (Array.isArray(obj.series_docs)) {
    for (const d of obj.series_docs) {
      if (!d || typeof d !== "object" || Array.isArray(d)) continue;
      const rec = d as Record<string, unknown>;
      const fileId = asText(rec.file_id).trim();
      const title = asText(rec.title).trim();
      const link = asText(rec.link).trim();
      if (fileId && link) seriesDocs.push({ file_id: fileId, title: title || "Shared series notes", link });
    }
  }

  const prepBullets: MeetingPrepBullet[] = [];
  if (Array.isArray(obj.prep_bullets)) {
    for (const b of obj.prep_bullets) {
      if (!b || typeof b !== "object" || Array.isArray(b)) continue;
      const rec = b as Record<string, unknown>;
      const text = asText(rec.text).trim();
      if (!text) continue;
      const refs = parseStringArray(rec.refs).map((r) => r.trim());
      prepBullets.push({ text, refs });
    }
  }

  const openTasks: CachedOpenTask[] = [];
  if (Array.isArray(obj.open_tasks)) {
    for (const t of obj.open_tasks) {
      if (!t || typeof t !== "object" || Array.isArray(t)) continue;
      const rec = t as Record<string, unknown>;
      const id = asText(rec.id).trim();
      if (!id) continue;
      const edge = asText(rec.edge).trim();
      const reason = asText(rec.reason).trim();
      const quote = asText(rec.quote).trim();
      openTasks.push(quote ? { id, edge, reason, quote } : { id, edge, reason });
    }
  }

  const waitingOnOthers: CachedWaiting[] = [];
  if (Array.isArray(obj.waiting_on_others)) {
    for (const w of obj.waiting_on_others) {
      if (!w || typeof w !== "object" || Array.isArray(w)) continue;
      const rec = w as Record<string, unknown>;
      const id = asText(rec.id).trim();
      if (!id) continue;
      waitingOnOthers.push({
        id,
        edge: asText(rec.edge).trim(),
        reason: asText(rec.reason).trim(),
      });
    }
  }

  const doneSinceLast: CachedDone[] = [];
  if (Array.isArray(obj.done_since_last)) {
    for (const d of obj.done_since_last) {
      if (!d || typeof d !== "object" || Array.isArray(d)) continue;
      const rec = d as Record<string, unknown>;
      const id = asText(rec.id).trim();
      if (!id) continue;
      doneSinceLast.push({ id, reason: asText(rec.reason).trim() });
    }
  }

  const notes: CachedNote[] = [];
  if (Array.isArray(obj.notes)) {
    for (const n of obj.notes) {
      if (!n || typeof n !== "object" || Array.isArray(n)) continue;
      const rec = n as Record<string, unknown>;
      const id = asText(rec.id).trim();
      if (!id) continue;
      notes.push({ id, edge: asText(rec.edge).trim() });
    }
  }

  return {
    version: 1,
    project: asText(obj.project).trim(),
    prev_occurrence_at: asText(obj.prev_occurrence_at).trim(),
    series_docs: seriesDocs,
    series_meeting_ids: parseStringArray(obj.series_meeting_ids),
    related_meeting_ids: parseStringArray(obj.related_meeting_ids),
    prep_bullets: prepBullets,
    open_tasks: openTasks,
    waiting_on_others: waitingOnOthers,
    done_since_last: doneSinceLast,
    notes,
  };
}

function titleDateStamps(title: string): string[] {
  return (title.match(/\b\d{4}[-/]\d{2}[-/]\d{2}(?=\b|T\d)/g) ?? []).map((s) => s.replaceAll("/", "-"));
}

function titleDateMatchesDay(title: string, day: string, utcDay: string): boolean {
  const stamps = titleDateStamps(title);
  if (!stamps.length) return true;
  if (stamps.length !== 1) return false;
  return stamps[0] === day || stamps[0] === utcDay;
}

function findMatchingProject(title: string, settings: Settings): ProjectConfig | null {
  const tokens = tokenize(title);
  for (const p of settings.projects) {
    const short = p.shorthand.trim().toLowerCase();
    if (short.length >= 2 && tokens.has(short)) return p;
    const nameTokens = [...tokenize(p.name)];
    if (nameTokens.length && nameTokens.every((t) => tokens.has(t))) return p;
  }
  return null;
}

function taskMatchesProject(projectValue: string, project: ProjectConfig | null): boolean {
  if (!project) return false;
  const low = projectValue.trim().toLowerCase();
  if (!low) return false;
  return low === project.shorthand.trim().toLowerCase() || low === project.name.trim().toLowerCase();
}

function userSelfTokens(settings: Settings): Set<string> {
  const out = new Set<string>();
  for (const raw of [settings.user.name, ...settings.user.aliases]) {
    for (const tok of tokenize(raw)) out.add(tok);
  }
  return out;
}

function extractTopicConcepts(title: string, settings: Settings, project: ProjectConfig | null): Concept[] {
  const all = queryConcepts(title, settings);
  const projectTokens = new Set<string>();
  if (project) {
    const short = project.shorthand.trim().toLowerCase();
    if (short.length >= 2) projectTokens.add(short);
    for (const tok of tokenize(project.name)) projectTokens.add(tok);
  }
  const self = userSelfTokens(settings);
  return all.filter((concept) => {
    if (concept.some((s) => projectTokens.has(s))) return false;
    if (concept.every((s) => MEETING_TYPE_WORDS.has(s) || EXTRA_GENERIC_MEETING_WORDS.has(s))) return false;
    if (concept.every((s) => self.has(s))) return false;
    return true;
  });
}

function dedupeMeetings(list: MeetingMemory[]): MeetingMemory[] {
  const seen = new Map<string, number>();
  const out: MeetingMemory[] = [];
  for (const m of list) {
    const key = m.date ? `${normalizeMeetingTitle(m.title)}|${m.date}` : `id:${m.file_id}`;
    const existingIdx = seen.get(key);
    if (existingIdx === undefined) {
      seen.set(key, out.length);
      out.push(m);
      continue;
    }
    const prev = out[existingIdx];
    if (!prev) continue;
    const richness = (x: MeetingMemory) =>
      (titleDateStamps(x.title).length === 1 ? 10 : 0) +
      (x.note_tab ? 4 : 0) +
      (x.summary ? 2 : 0) +
      x.decisions.length * 2 +
      x.my_action_items.length * 2 +
      x.waiting_on_others.length +
      x.open_questions.length;
    if (richness(m) > richness(prev)) out[existingIdx] = m;
  }
  return out;
}

function toCalEventRow(row: Row): CalEventRow {
  const threadId = str(row.thread_id);
  const title = str(row.title);
  const start = str(row.start);
  const ts = str(row.item_timestamp);
  return {
    source_key: str(row.source_key),
    container: str(row.container),
    thread_id: threadId,
    base_series: threadId ? baseSeriesId(threadId) : "",
    item_timestamp: ts,
    title,
    norm_title: normalizeMeetingTitle(title),
    day: start.slice(0, 10),
    utc_day: ts.slice(0, 10),
    status: str(row.status),
    my_rsvp: str(row.my_rsvp),
    attached_doc_ids: parseStringArray(row.doc_ids),
    attached_docs: parseStringArray(row.docs),
  };
}

function hasMemoryContent(m: MeetingMemory): boolean {
  return Boolean(
    m.summary ||
      m.decisions.length ||
      m.my_action_items.length ||
      m.waiting_on_others.length ||
      m.open_questions.length ||
      m.note_tab,
  );
}

// ---- Jira & GitHub PR Ref Extraction (parity with core/groups.py + core/jira_identity.py) ----

function jiraOrigin(url: string): string {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) return "";
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port && parsed.port !== "443" ? `:${parsed.port}` : "";
    return `https://${host}${port}`;
  } catch {
    return "";
  }
}

function jiraBrowseRef(url: string): string {
  const site = jiraOrigin(url);
  if (!site) return "";
  try {
    const parsed = new URL(url.trim());
    const m = JIRA_BROWSE_PATH_RE.exec(parsed.pathname);
    return m?.[1] ? `${site}/browse/${m[1].toUpperCase()}` : "";
  } catch {
    return "";
  }
}

function jiraKeyOfBrowse(ref: string): string {
  const idx = ref.lastIndexOf("/");
  return idx >= 0 ? ref.slice(idx + 1).toUpperCase() : "";
}

function extractJiraMentioned(text: string): string[] {
  const found: string[] = [];
  const unsupported = new Set<string>();
  JIRA_MENTION_RE.lastIndex = 0;
  let m: RegExpExecArray | null = JIRA_MENTION_RE.exec(text);
  while (m !== null) {
    const urlPart = m[1];
    const keyPart = m[2];
    if (!urlPart && keyPart) {
      found.push(keyPart.toUpperCase());
    } else if (urlPart) {
      const cleaned = urlPart.replace(/[.,;:!?\]]+$/, "");
      const browse = jiraBrowseRef(cleaned);
      if (browse) {
        found.push(browse);
      } else {
        JIRA_BARE_RE.lastIndex = 0;
        let b: RegExpExecArray | null = JIRA_BARE_RE.exec(urlPart);
        while (b !== null) {
          unsupported.add(b[0].toUpperCase());
          b = JIRA_BARE_RE.exec(urlPart);
        }
        const label = JIRA_LABEL_RE.exec(text.slice(0, m.index));
        if (label?.[1]) unsupported.add(label[1].toUpperCase());
      }
    }
    m = JIRA_MENTION_RE.exec(text);
  }
  const unique = [...new Set(found.filter((r) => !unsupported.has(r)))];
  const linked = new Set(unique.filter((r) => r.startsWith("https://") && r.includes("/browse/")).map(jiraKeyOfBrowse));
  return unique.filter((r) => !linked.has(r));
}

function extractRefs(rawText: string): ExtractedRefs {
  const prRefs = new Set<string>();
  const qualifiedJira = new Set<string>();
  const bareJira = new Set<string>();
  if (!rawText.trim()) return { prRefs, qualifiedJira, bareJira };
  const text = rawText.replace(HTML_DELIM_RE, " ");

  PR_URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null = PR_URL_RE.exec(text);
  while (m !== null) {
    if (m[1] && m[2]) prRefs.add(`${m[1]}#${m[2]}`.toLowerCase());
    m = PR_URL_RE.exec(text);
  }
  PR_QUALIFIED_RE.lastIndex = 0;
  m = PR_QUALIFIED_RE.exec(text);
  while (m !== null) {
    if (m[1] && m[2]) prRefs.add(`${m[1]}#${m[2]}`.toLowerCase());
    m = PR_QUALIFIED_RE.exec(text);
  }
  for (const ref of extractJiraMentioned(text)) {
    if (ref.startsWith("https://")) qualifiedJira.add(ref);
    else bareJira.add(ref.toUpperCase());
  }
  return { prRefs, qualifiedJira, bareJira };
}

function hasAnyRefs(refs: ExtractedRefs): boolean {
  return refs.prRefs.size > 0 || refs.qualifiedJira.size > 0 || refs.bareJira.size > 0;
}

function buildDescriptionRefText(payload: Record<string, unknown>, seriesDocs: readonly SeriesDoc[] = []): string {
  const parts: string[] = [];
  const desc = asText(payload.description).trim();
  if (desc) parts.push(desc);
  for (const name of parseStringArray(payload.attached_docs)) {
    const trimmed = name.trim();
    if (trimmed && !DOC_ID.test(trimmed)) parts.push(trimmed);
  }
  for (const sd of seriesDocs) {
    if (sd.title) parts.push(sd.title);
  }
  return parts.join("\n");
}

function buildJiraSiteMap(settings: Settings, taskRows: readonly Row[]): Map<string, Set<string>> {
  const sites = new Map<string, Set<string>>();
  const add = (url: string, keys: readonly string[]) => {
    const site = jiraOrigin(url);
    if (!site) return;
    for (const k of keys) {
      const prefix = k.trim().toUpperCase();
      if (!prefix) continue;
      let set = sites.get(prefix);
      if (!set) {
        set = new Set();
        sites.set(prefix, set);
      }
      set.add(site);
    }
  };
  for (const p of settings.projects) {
    add(p.jira_site, p.jira_project_keys.length ? p.jira_project_keys : [p.shorthand]);
  }
  for (const r of taskRows) {
    const sid = str(r.source_id);
    if (sid.startsWith("jira:")) {
      const browse = jiraBrowseRef(sid.slice(5));
      if (browse) {
        const prefix = jiraKeyOfBrowse(browse).split("-")[0] ?? "";
        add(jiraOrigin(browse), [prefix]);
      }
    }
    const linkBrowse = jiraBrowseRef(str(r.link));
    if (linkBrowse) {
      const prefix = jiraKeyOfBrowse(linkBrowse).split("-")[0] ?? "";
      add(jiraOrigin(linkBrowse), [prefix]);
    }
  }
  return sites;
}

function taskRefs(row: Row): ExtractedRefs {
  const prRefs = new Set<string>();
  const qualifiedJira = new Set<string>();
  const bareJira = new Set<string>();

  const addRef = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const browse = jiraBrowseRef(trimmed);
    if (browse) {
      qualifiedJira.add(browse);
      return;
    }
    if (/^[A-Z][A-Z0-9]{1,9}-\d+$/i.test(trimmed)) {
      bareJira.add(trimmed.toUpperCase());
      return;
    }
    const extracted = extractRefs(trimmed);
    for (const p of extracted.prRefs) prRefs.add(p);
    for (const q of extracted.qualifiedJira) qualifiedJira.add(q);
    for (const b of extracted.bareJira) bareJira.add(b);
  };

  for (const r of parseStringArray(row.refs_json)) addRef(r);
  const sid = str(row.source_id).trim();
  if (sid) {
    if (sid.startsWith("jira:")) addRef(sid.slice(5));
    else if (sid.startsWith("github:") || sid.startsWith("review:") || sid.startsWith("pr:")) {
      addRef(sid.slice(sid.indexOf(":") + 1));
    }
  }
  const link = str(row.link).trim();
  if (link) {
    const browse = jiraBrowseRef(link);
    if (browse) qualifiedJira.add(browse);
    const linkPr = extractRefs(link);
    for (const p of linkPr.prRefs) prRefs.add(p);
  }

  // Qualified browse URLs supersede matching bare keys on the same task.
  for (const q of qualifiedJira) bareJira.delete(jiraKeyOfBrowse(q));
  return { prRefs, qualifiedJira, bareJira };
}

function matchTaskToDescriptionRefs(
  row: Row,
  descRefs: ExtractedRefs,
  jiraSites: Map<string, Set<string>>,
): string | null {
  if (!hasAnyRefs(descRefs)) return null;
  const tRefs = taskRefs(row);

  for (const pr of descRefs.prRefs) {
    if (tRefs.prRefs.has(pr)) return pr;
  }

  for (const q of descRefs.qualifiedJira) {
    if (tRefs.qualifiedJira.has(q)) return jiraKeyOfBrowse(q);
    const key = jiraKeyOfBrowse(q);
    if (tRefs.bareJira.has(key)) {
      // Do not match if task explicitly binds this key to a different Jira site.
      const conflicting = [...tRefs.qualifiedJira].some((tq) => jiraKeyOfBrowse(tq) === key && tq !== q);
      if (!conflicting) return key;
    }
  }

  for (const key of descRefs.bareJira) {
    const prefix = key.split("-")[0] ?? "";
    const configured = jiraSites.get(prefix);
    const ambiguous = Boolean(configured && configured.size > 1);
    if (ambiguous) continue;
    if (tRefs.bareJira.has(key)) return key;
    if (configured && configured.size === 1) {
      const onlySite = [...configured][0];
      if (onlySite && tRefs.qualifiedJira.has(`${onlySite}/browse/${key}`)) return key;
    } else if (!configured || configured.size === 0) {
      // Single observed site on the task itself with no competing site configured.
      if ([...tRefs.qualifiedJira].some((tq) => jiraKeyOfBrowse(tq) === key)) return key;
    }
  }

  return null;
}

// ---- Person Directory & Attendee Resolution (parity with core/meeting_briefs.py) ----

function normPersonName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nonHonorificWords(normName: string): string[] {
  const words = normName.split(" ").filter(Boolean);
  let i = 0;
  while (i < words.length && HONORIFIC_PREFIXES.has(words[i] ?? "")) i++;
  return words.slice(i);
}

function strippedPersonName(normName: string): string {
  return nonHonorificWords(normName).join(" ");
}

function firstGivenToken(normName: string): string {
  const words = nonHonorificWords(normName);
  const first = words[0] ?? "";
  return first.length >= 3 ? first : "";
}

function parseEmailHeaderEntries(raw: string): { name: string; email: string }[] {
  if (!raw.trim()) return [];
  const entries: { name: string; email: string }[] = [];
  // Split on commas outside quotes.
  const parts: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (const ch of raw) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
    } else if (ch === "," && !inQuotes) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const angle = /^(.*?)<([^<>@\s]+@[^<>@\s]+)>/.exec(trimmed);
    if (angle) {
      const name = (angle[1] ?? "").replace(/^["'\s]+|["'\s]+$/g, "").trim();
      const email = (angle[2] ?? "").trim().toLowerCase();
      entries.push({ name, email });
      continue;
    }
    const bare = /\b([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)\b/.exec(trimmed);
    if (bare?.[1]) {
      entries.push({ name: "", email: bare[1].toLowerCase() });
    } else {
      entries.push({ name: trimmed.replace(/^["'\s]+|["'\s]+$/g, ""), email: "" });
    }
  }
  return entries;
}

function buildSelfIdentity(settings: Settings): SelfIdentity {
  const emails = new Set<string>();
  const email = settings.user.email.trim().toLowerCase();
  if (email) emails.add(email);

  const fullNames = new Set<string>();
  const strippedNames = new Set<string>();
  const singleTokens = new Set<string>();

  for (const raw of [settings.user.name, ...settings.user.aliases]) {
    const n = normPersonName(raw);
    if (!n) continue;
    fullNames.add(n);
    const s = strippedPersonName(n);
    if (s) strippedNames.add(s);
    const words = nonHonorificWords(n);
    if (words.length === 1 && words[0] && words[0].length >= 2) singleTokens.add(words[0]);
  }
  const primaryFirst = firstGivenToken(normPersonName(settings.user.name));
  if (primaryFirst) singleTokens.add(primaryFirst);

  return { emails, fullNames, strippedNames, singleTokens };
}

function isSelfPerson(name: string, email: string, self: SelfIdentity): boolean {
  const lowEmail = email.trim().toLowerCase();
  if (lowEmail && self.emails.has(lowEmail)) return true;
  const n = normPersonName(name);
  if (!n) return false;
  if (n === "me" || n === "self") return true;
  if (self.fullNames.has(n)) return true;
  const s = strippedPersonName(n);
  if (s && self.strippedNames.has(s)) return true;
  const words = nonHonorificWords(n);
  if (words.length === 1 && words[0] && self.singleTokens.has(words[0])) return true;
  return false;
}

function buildPersonDirectory(
  gmailRows: readonly Row[],
  calRows: readonly Row[],
  chatUsersRaw: string,
  settings: Settings,
  currentPayload?: Record<string, unknown>,
): PersonDirectory {
  const namesByEmail = new Map<string, Set<string>>();
  const emailsByName = new Map<string, Set<string>>();
  const allMultiWordNames = new Set<string>();

  const observe = (rawName: string, rawEmail: string) => {
    const email = rawEmail.trim().toLowerCase();
    const cleanedName = rawName.includes("@") ? "" : rawName.trim();
    const n = normPersonName(cleanedName);
    const s = strippedPersonName(n);
    const words = nonHonorificWords(n);
    if (words.length >= 2 && s) allMultiWordNames.add(s);

    if (email && s) {
      let names = namesByEmail.get(email);
      if (!names) {
        names = new Set();
        namesByEmail.set(email, names);
      }
      names.add(s);
      if (n && n !== s) names.add(n);

      for (const key of new Set([s, n])) {
        if (!key) continue;
        let emails = emailsByName.get(key);
        if (!emails) {
          emails = new Set();
          emailsByName.set(key, emails);
        }
        emails.add(email);
      }
    }
  };

  for (const r of gmailRows) {
    for (const col of [str(r.f), str(r.t), str(r.c)]) {
      for (const entry of parseEmailHeaderEntries(col)) observe(entry.name, entry.email);
    }
  }

  const observeCalPayload = (org: string, orgEmail: string, recsRaw: unknown) => {
    if (org || orgEmail) observe(org, orgEmail);
    let recs: unknown = recsRaw;
    if (typeof recsRaw === "string" && recsRaw.trim()) {
      try {
        recs = JSON.parse(recsRaw);
      } catch {
        recs = [];
      }
    }
    if (Array.isArray(recs)) {
      for (const item of recs) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        observe(asText(rec.name), asText(rec.email));
      }
    }
  };

  for (const r of calRows) observeCalPayload(str(r.org), str(r.org_email), r.recs);
  if (currentPayload) {
    observeCalPayload(
      asText(currentPayload.organizer),
      asText(currentPayload.organizer_email),
      currentPayload.attendee_records,
    );
  }

  if (chatUsersRaw.trim()) {
    try {
      const parsed: unknown = JSON.parse(chatUsersRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const val of Object.values(parsed as Record<string, unknown>)) {
          if (typeof val === "string") {
            observe(val, "");
          } else if (val && typeof val === "object" && !Array.isArray(val)) {
            const rec = val as Record<string, unknown>;
            observe(asText(rec.display_name) || asText(rec.name), asText(rec.email));
          }
        }
      }
    } catch {
      // Ignore corrupt chat_users JSON
    }
  }

  for (const overrideName of Object.values(settings.chat.user_name_overrides)) {
    observe(overrideName, "");
  }

  // Check first-name ambiguity counting ONLY distinct emails + multi-word names without an email.
  const identitiesByFirst = new Map<string, Set<string>>();
  const addFirstIdentity = (tok: string, id: string) => {
    if (!tok) return;
    let set = identitiesByFirst.get(tok);
    if (!set) {
      set = new Set();
      identitiesByFirst.set(tok, set);
    }
    set.add(id);
  };

  for (const [email, names] of namesByEmail.entries()) {
    for (const name of names) {
      addFirstIdentity(firstGivenToken(name), `email:${email}`);
    }
  }
  for (const multi of allMultiWordNames) {
    if (emailsByName.has(multi)) continue;
    addFirstIdentity(firstGivenToken(multi), `name:${multi}`);
  }

  const ambiguousFirstTokens = new Set<string>();
  for (const [tok, ids] of identitiesByFirst.entries()) {
    if (ids.size > 1) ambiguousFirstTokens.add(tok);
  }

  return { namesByEmail, emailsByName, ambiguousFirstTokens };
}

function extractEventAttendees(
  payload: Record<string, unknown>,
  settings: Settings,
  directory: PersonDirectory,
): EventAttendees {
  const self = buildSelfIdentity(settings);
  const emails = new Map<string, string>();
  const fullNames = new Map<string, string>();
  const strippedNames = new Map<string, string>();
  const firstTokens = new Map<string, { label: string; anySingleWord: boolean }>();

  type ActiveOther = { name: string; email: string };
  const activeOthers: ActiveOther[] = [];
  const seenEmails = new Set<string>();
  const seenNames = new Set<string>();
  const declinedEmails = new Set<string>();
  const declinedNames = new Set<string>();

  let hasSelfInRecords = false;
  let declinedOtherCount = 0;
  let recordCount = 0;
  let hasLegacyOverflow = false;
  let usedRecords = false;
  let usedLegacyList = false;

  const rawRecords = payload.attendee_records;
  if (Array.isArray(rawRecords) && rawRecords.length > 0) {
    usedRecords = true;
    for (const item of rawRecords) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      recordCount++;
      const rec = item as Record<string, unknown>;
      const rawName = asText(rec.name).trim();
      const rawEmail = asText(rec.email).trim().toLowerCase();
      const status = asText(rec.status).trim().toLowerCase();
      const isSelf = rec.self === true || isSelfPerson(rawName, rawEmail, self);
      if (isSelf) {
        hasSelfInRecords = true;
        continue;
      }
      if (status === "declined") {
        declinedOtherCount++;
        if (rawEmail) declinedEmails.add(rawEmail);
        const sn = strippedPersonName(normPersonName(rawName));
        if (sn) declinedNames.add(sn);
        continue;
      }
      activeOthers.push({ name: rawName, email: rawEmail });
      if (rawEmail) seenEmails.add(rawEmail);
      const sn = strippedPersonName(normPersonName(rawName));
      if (sn) seenNames.add(sn);
    }
  } else if (Array.isArray(payload.attendees) && payload.attendees.length > 0) {
    usedLegacyList = true;
    for (const rawEntry of payload.attendees) {
      if (typeof rawEntry !== "string") continue;
      const trimmed = rawEntry.trim();
      if (!trimmed) continue;
      if (/^\.\.\.\s*\+\d+\s+more$/i.test(trimmed)) {
        hasLegacyOverflow = true;
        continue;
      }
      const statusMatch = /^(.*?)\s*\(([^()]+)\)$/.exec(trimmed);
      const whoPart = (statusMatch?.[1] ?? trimmed).trim();
      const status = (statusMatch?.[2] ?? "").trim().toLowerCase();
      const isEmail = whoPart.includes("@");
      const rawEmail = isEmail ? whoPart.toLowerCase() : "";
      const rawName = isEmail ? "" : whoPart;
      if (isSelfPerson(rawName, rawEmail, self)) {
        hasSelfInRecords = true;
        continue;
      }
      if (status === "declined") {
        declinedOtherCount++;
        if (rawEmail) declinedEmails.add(rawEmail);
        const sn = strippedPersonName(normPersonName(rawName));
        if (sn) declinedNames.add(sn);
        continue;
      }
      activeOthers.push({ name: rawName, email: rawEmail });
      if (rawEmail) seenEmails.add(rawEmail);
      const sn = strippedPersonName(normPersonName(rawName));
      if (sn) seenNames.add(sn);
    }
  }

  // Always include non-self organizer / organizer_email unless declined or already represented.
  const orgName = asText(payload.organizer).trim();
  const orgEmail =
    asText(payload.organizer_email).trim().toLowerCase() || (orgName.includes("@") ? orgName.toLowerCase() : "");
  const cleanOrgName = orgName.includes("@") ? "" : orgName;
  const orgStripped = strippedPersonName(normPersonName(cleanOrgName));
  if ((cleanOrgName || orgEmail) && !isSelfPerson(cleanOrgName, orgEmail, self)) {
    const orgDeclined = (orgEmail && declinedEmails.has(orgEmail)) || (orgStripped && declinedNames.has(orgStripped));
    const orgSeen = (orgEmail && seenEmails.has(orgEmail)) || (orgStripped && seenNames.has(orgStripped));
    if (!orgDeclined && !orgSeen) {
      activeOthers.push({ name: cleanOrgName, email: orgEmail });
    }
  }

  // Small (<= 5 active other attendees) vs Large (> 5 or omitted/truncated/empty roster).
  // Handles both post-PR1 `attendee_count` AND pre-PR1 legacy payloads with `attendees` <= 12.
  const rawCount = payload.attendee_count;
  const hasExplicitCount = typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount > 0;
  let otherCount = activeOthers.length;
  let isLargeCall: boolean;
  if (payload.attendeesOmitted === true) {
    isLargeCall = true;
  } else if (hasExplicitCount) {
    if (recordCount >= rawCount) {
      otherCount = activeOthers.length;
    } else {
      otherCount = Math.max(activeOthers.length, rawCount - (hasSelfInRecords ? 1 : 0) - declinedOtherCount);
    }
    isLargeCall = otherCount > 5;
  } else if (usedRecords) {
    // Post-PR1 omitted payloads lack `attendee_count` while still carrying `attendee_records`.
    isLargeCall = true;
  } else if (usedLegacyList) {
    // Pre-PR1 calendar rows have `attendees` without `attendee_records`/`attendee_count`.
    isLargeCall = hasLegacyOverflow || activeOthers.length === 0 || activeOthers.length > 5;
  } else {
    // Empty/missing attendee list (e.g. attendeesOmitted or unpopulated invite): treat conservatively as large.
    isLargeCall = true;
  }

  const registerName = (name: string, label: string) => {
    const n = normPersonName(name);
    if (!n) return;
    if (!fullNames.has(n)) fullNames.set(n, label);
    const s = strippedPersonName(n);
    if (s && !strippedNames.has(s)) strippedNames.set(s, label);
    const words = nonHonorificWords(n);
    const first = firstGivenToken(n);
    if (first && !directory.ambiguousFirstTokens.has(first)) {
      const prev = firstTokens.get(first);
      firstTokens.set(first, {
        label: prev?.label || label,
        anySingleWord: Boolean(prev?.anySingleWord) || words.length === 1,
      });
    }
  };

  for (const person of activeOthers) {
    const label = person.name || person.email;
    if (person.email) {
      if (!emails.has(person.email)) emails.set(person.email, label);
      const dirNames = directory.namesByEmail.get(person.email);
      if (dirNames) {
        for (const dn of dirNames) registerName(dn, label);
      }
    }
    if (person.name) {
      registerName(person.name, label);
      const s = strippedPersonName(normPersonName(person.name));
      const dirEmails = directory.emailsByName.get(s) ?? directory.emailsByName.get(normPersonName(person.name));
      if (dirEmails) {
        for (const de of dirEmails) {
          if (!emails.has(de)) emails.set(de, label);
          const extraNames = directory.namesByEmail.get(de);
          if (extraNames) {
            for (const en of extraNames) registerName(en, label);
          }
        }
      }
    }
  }

  return { emails, fullNames, strippedNames, firstTokens, otherCount, isLargeCall };
}

function matchAttendeeField(rawField: string, attendees: EventAttendees, self: SelfIdentity): string | null {
  if (!rawField.trim()) return null;
  const parts = rawField.split(/[,;/]|\s+(?:and|&)\s+/i);
  for (const rawPart of parts) {
    const part = rawPart.replace(/\([^)]*\)/g, " ").trim();
    if (!part) continue;

    // 1. Direct email match inside part (e.g. "Ishmamur <ishmamur@co.com>" or bare email).
    const emailMatch = /\b([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)\b/.exec(part);
    const partEmail = emailMatch?.[1]?.toLowerCase() ?? "";
    const nameOnly = part
      .replace(/<[^>]+>/g, " ")
      .replace(/\b[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+\b/g, " ")
      .trim();

    if (isSelfPerson(nameOnly, partEmail, self)) continue;

    if (partEmail) {
      const hit = attendees.emails.get(partEmail);
      if (hit) return hit;
    }

    const norm = normPersonName(nameOnly);
    if (!norm) continue;
    // Exact full-name match requires >= 2 words; single-word names go through the unambiguous first-name guard below.
    const words = nonHonorificWords(norm);
    if (words.length >= 2) {
      const fullHit = attendees.fullNames.get(norm);
      if (fullHit) return fullHit;

      const stripped = strippedPersonName(norm);
      if (stripped) {
        const strippedHit = attendees.strippedNames.get(stripped);
        if (strippedHit) return strippedHit;
      }
    }

    const first = firstGivenToken(norm);
    if (first) {
      const tokenEntry = attendees.firstTokens.get(first);
      // Only use first-name match when at least one side has a single given name (never match "Adib Hasan" to "Adib Rahman").
      if (tokenEntry && (words.length === 1 || tokenEntry.anySingleWord)) {
        return tokenEntry.label;
      }
    }
  }
  return null;
}

// ---- Task View & Provenance Helpers ----

function parseFacts(row: Row): Record<string, unknown> {
  try {
    const f: unknown = JSON.parse(str(row.facts_json) || "{}");
    return f && typeof f === "object" && !Array.isArray(f) ? (f as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toRankTask(row: Row): RankTask {
  return {
    id: str(row.id),
    title: str(row.title),
    kind: str(row.kind) || "task",
    origin: str(row.origin) || "other",
    impact: str(row.impact) || "none",
    priority: str(row.priority).trim().toLowerCase(),
    due_date: row.due_date === null || row.due_date === undefined ? null : str(row.due_date) || null,
    planned_date: row.planned_date === null || row.planned_date === undefined ? null : str(row.planned_date) || null,
    waiting_on_me: str(row.waiting_on_me),
    source_id: row.source_id === null || row.source_id === undefined ? null : str(row.source_id) || null,
    first_seen: str(row.first_seen),
    last_activity: str(row.last_activity),
    created_at: str(row.created_at),
    facts: parseFacts(row),
  };
}

function toTaskView(
  row: Row,
  settings: Settings,
  today: string,
  nowMs: number,
): { task: TaskView; sort: (string | number)[] } {
  const status = str(row.status);
  if (ACTIVE.includes(status)) {
    const ranked = rankWithPlan(toRankTask(row), settings.ranking, today, settings.user.timezone, nowMs);
    return { task: view(row, ranked), sort: ranked.sort };
  }
  return { task: view(row), sort: [0, 9, "9999", 9, 9, 9, str(row.first_seen), str(row.id)] };
}

function hasSeriesProvenance(row: Row, seriesKey: string, seriesSourceSet: ReadonlySet<string>): boolean {
  const evidence = parseEvidenceEntries(row.evidence_json);
  for (const ev of evidence) {
    if (seriesKey && ev.calendar_series_id && ev.calendar_series_id === seriesKey) return true;
    if (ev.source && seriesSourceSet.has(ev.source)) return true;
  }
  const sources = parseStringArray(row.sources_json);
  return sources.some((s) => seriesSourceSet.has(s));
}

function seriesEvidenceMeta(
  row: Row,
  seriesKey: string,
  seriesSourceSet: ReadonlySet<string>,
  latestSeriesSource: string,
): { reason: string; quote?: string } {
  const evidence = parseEvidenceEntries(row.evidence_json);
  const matched =
    evidence.find((e) => (seriesKey && e.calendar_series_id === seriesKey) || seriesSourceSet.has(e.source)) ??
    evidence[0];
  const quote = matched?.quote || "";
  if (matched?.why) return quote ? { reason: matched.why, quote } : { reason: matched.why };
  const fromLast =
    Boolean(latestSeriesSource) &&
    (matched?.source === latestSeriesSource || parseStringArray(row.sources_json).includes(latestSeriesSource));
  const who = matched?.who || str(row.requester).trim();
  const base = fromLast ? "From last session" : "From this series";
  const reason = who ? `${base} · asked by ${who}` : base;
  return quote ? { reason, quote } : { reason };
}

function firstQuoteFromRow(row: Row): string {
  for (const ev of parseEvidenceEntries(row.evidence_json)) {
    if (ev.quote) return ev.quote;
  }
  return "";
}

function formatPrevLabel(prevOccurrenceAt: string, tz: string): string {
  if (!prevOccurrenceAt) return "";
  const day = prevOccurrenceAt.length === 10 ? prevOccurrenceAt : dayIn(parseIso(prevOccurrenceAt), tz);
  const dt = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(dt.getTime())) return day;
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function filterPersonalNotes(rows: readonly Row[], query: string, limit: number): PersonalNoteView[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const words = q.split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const out: PersonalNoteView[] = [];
  for (const row of rows) {
    const hay = `${str(row.id)} ${str(row.title)} ${str(row.body)}`.toLowerCase();
    if (words.every((w) => hay.includes(w))) {
      out.push(noteView(row));
      if (out.length >= limit) break;
    }
  }
  return out;
}

function filterPrepBullets(
  bullets: readonly MeetingPrepBullet[],
  validTaskIds: ReadonlySet<string>,
  validWaitingIds: ReadonlySet<string>,
): MeetingPrepBullet[] {
  const out: MeetingPrepBullet[] = [];
  for (const b of bullets) {
    let hadEntityRef = false;
    const keptRefs: string[] = [];
    for (const ref of b.refs) {
      if (TASK_ID_RE.test(ref)) {
        hadEntityRef = true;
        if (validTaskIds.has(ref.toUpperCase()) || validTaskIds.has(ref)) keptRefs.push(ref);
      } else if (WAITING_ID_RE.test(ref)) {
        hadEntityRef = true;
        if (validWaitingIds.has(ref.toUpperCase()) || validWaitingIds.has(ref)) keptRefs.push(ref);
      } else if (ref) {
        keptRefs.push(ref);
      }
    }
    if (hadEntityRef && keptRefs.length === 0) continue;
    out.push({ text: b.text, refs: keptRefs });
  }
  return out;
}

function completedAfterPrev(completedAt: string, prevMs: number, allowWhenNoPrev = false): boolean {
  if (!completedAt) return false;
  const compMs = parseIso(completedAt);
  if (!Number.isFinite(compMs)) return false;
  if (!Number.isFinite(prevMs)) return allowWhenNoPrev;
  return compMs > prevMs;
}

// ---- Cache Hit Live Overlay (2nd batched ws.many() call) ----

async function buildCachedMeetingContext(
  ws: Db,
  settings: Settings,
  eventKey: string,
  payload: Record<string, unknown>,
  seriesKey: string,
  briefRow: Row,
  cached: CachedBrief,
  matchedProject: ProjectConfig | null,
  topicConcepts: readonly Concept[],
  nowMs: number,
): Promise<MeetingContextBundle> {
  const eventTitle = asText(payload.title);
  const eventStart = asText(payload.start);
  const eventEnd = asText(payload.end);
  const tz = settings.user.timezone;
  const today = dayIn(nowMs, tz);
  const generatedAt = str(briefRow.generated_at);
  const hasGeneratedAt = Boolean(generatedAt) && Number.isFinite(parseIso(generatedAt));
  const briefMode: "ai" | "deterministic" = str(briefRow.mode) === "ai" ? "ai" : "deterministic";
  const descRefs = extractRefs(buildDescriptionRefText(payload, cached.series_docs));
  const hasDescRefs = hasAnyRefs(descRefs);
  const effectiveProject =
    matchedProject ??
    settings.projects.find(
      (p) =>
        p.shorthand.toLowerCase() === cached.project.toLowerCase() ||
        p.name.toLowerCase() === cached.project.toLowerCase(),
    ) ??
    null;
  const projectConcept: Concept | null = effectiveProject
    ? (queryConcepts(effectiveProject.shorthand || effectiveProject.name, settings)[0] ?? null)
    : null;
  const personalQuery = topicConcepts.length
    ? topicConcepts.map((c) => c[0] ?? "").join(" ")
    : effectiveProject?.name || cached.project || eventTitle;

  const cachedTaskIds = [
    ...new Set([
      ...cached.open_tasks.map((t) => t.id),
      ...cached.done_since_last.map((t) => t.id),
      ...cached.prep_bullets.flatMap((b) => b.refs.filter((r) => TASK_ID_RE.test(r))),
    ]),
  ];
  const cachedNoteIds = [
    ...new Set([
      ...cached.waiting_on_others.map((w) => w.id),
      ...cached.notes.map((n) => n.id),
      ...cached.prep_bullets.flatMap((b) => b.refs.filter((r) => WAITING_ID_RE.test(r))),
    ]),
  ];
  const cachedTranscriptIds = [...new Set([...cached.series_meeting_ids, ...cached.related_meeting_ids])];

  // Build ONE single batched ws.many() call for the entire live overlay.
  const stmts: Stmt[] = [];
  const idx: Record<string, number> = {};
  const addStmt = (name: string, stmt: Stmt) => {
    idx[name] = stmts.length;
    stmts.push(stmt);
  };

  if (cachedTaskIds.length) {
    addStmt("cachedTasks", {
      sql: `SELECT * FROM tasks WHERE id IN (${cachedTaskIds.map(() => "?").join(",")}) AND ${WORK_NON_RSVP_SQL}`,
      args: cachedTaskIds,
    });
  }
  if (cachedNoteIds.length) {
    addStmt("cachedNotes", {
      sql: `SELECT id, type, title, who, due, link, first_seen, closed_at, sources_json, evidence_json
            FROM notes WHERE id IN (${cachedNoteIds.map(() => "?").join(",")}) AND closed_at IS NULL`,
      args: cachedNoteIds,
    });
  }
  if (cachedTranscriptIds.length) {
    addStmt("cachedTranscripts", {
      sql: `SELECT file_id, title, modified_time, extracted_yaml, substr(raw_markdown, 1, 32000) AS tabs
            FROM transcripts WHERE file_id IN (${cachedTranscriptIds.map(() => "?").join(",")}) AND status != 'auto_skipped'`,
      args: cachedTranscriptIds,
    });
  }
  if (hasGeneratedAt) {
    addStmt("deltaTasks", {
      sql: `SELECT * FROM tasks
            WHERE ${WORK_NON_RSVP_SQL} AND julianday(updated_at) > julianday(?)
            ORDER BY julianday(updated_at) DESC LIMIT 120`,
      args: [generatedAt],
    });
    addStmt("deltaWaiting", {
      sql: `SELECT id, type, title, who, due, link, first_seen, sources_json, evidence_json
            FROM notes WHERE type = 'waiting' AND closed_at IS NULL AND julianday(first_seen) > julianday(?)
            ORDER BY julianday(first_seen) DESC LIMIT 60`,
      args: [generatedAt],
    });
  }
  if (hasDescRefs) {
    addStmt("descRefTasks", {
      sql: `SELECT * FROM tasks
            WHERE status IN (${ACTIVE.map(() => "?").join(",")}) AND ${WORK_NON_RSVP_SQL}
            ORDER BY julianday(updated_at) DESC LIMIT 300`,
      args: ACTIVE,
    });
  }
  addStmt("chatUsers", { sql: "SELECT value FROM sync_state WHERE key = 'chat_users'" });
  addStmt("gmailDir", {
    sql: `SELECT json_extract(payload_json, '$.from') AS f,
                 json_extract(payload_json, '$.to') AS t,
                 json_extract(payload_json, '$.cc') AS c
          FROM raw_items WHERE source_type = 'gmail' AND json_valid(payload_json)
          ORDER BY item_timestamp DESC LIMIT 150`,
  });
  addStmt("calDir", {
    sql: `SELECT json_extract(payload_json, '$.organizer') AS org,
                 json_extract(payload_json, '$.organizer_email') AS org_email,
                 json_extract(payload_json, '$.attendee_records') AS recs
          FROM raw_items WHERE source_type = 'calendar' AND ${CURRENT_CALENDAR} AND json_valid(payload_json)
          ORDER BY item_timestamp DESC LIMIT 100`,
  });
  addStmt("personalNotes", {
    sql: "SELECT * FROM personal_notes ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT 100",
  });

  const results = await ws.many(stmts);
  const rowsOf = (name: string): Row[] => (idx[name] !== undefined ? (results[idx[name]] ?? []) : []);

  const cachedTaskRows = rowsOf("cachedTasks");
  const cachedNoteRows = rowsOf("cachedNotes");
  const cachedTranscriptRows = rowsOf("cachedTranscripts");
  const deltaTaskRows = rowsOf("deltaTasks");
  const deltaWaitingRows = rowsOf("deltaWaiting");
  const descRefTaskRows = rowsOf("descRefTasks");
  const chatUsersRaw = str(rowsOf("chatUsers")[0]?.value);
  const gmailDirRows = rowsOf("gmailDir");
  const calDirRows = rowsOf("calDir");
  const personalNoteRows = rowsOf("personalNotes");

  const directory = buildPersonDirectory(gmailDirRows, calDirRows, chatUsersRaw, settings, payload);
  const attendees = extractEventAttendees(payload, settings, directory);
  const self = buildSelfIdentity(settings);

  // Hydrate transcripts + cleaned note tabs in one pass.
  const transcriptById = new Map<string, MeetingMemory>();
  for (const row of cachedTranscriptRows) {
    const fileId = str(row.file_id);
    const rawTitle = str(row.title);
    const parsed = parseMeetingYaml(fileId, rawTitle, str(row.modified_time), str(row.extracted_yaml));
    const tab = noteTab(str(row.tabs), rawTitle);
    parsed.note_tab = tab;
    if (hasMemoryContent(parsed)) transcriptById.set(fileId, parsed);
  }
  const seriesMeetings = cached.series_meeting_ids
    .map((id) => transcriptById.get(id))
    .filter((m): m is MeetingMemory => m !== undefined);
  const relatedMeetings = cached.related_meeting_ids
    .map((id) => transcriptById.get(id))
    .filter((m): m is MeetingMemory => m !== undefined);

  const seriesSourceSet = new Set(cached.series_meeting_ids.map((id) => `transcript:${id}`));
  const latestSeriesSource = cached.series_meeting_ids[0] ? `transcript:${cached.series_meeting_ids[0]}` : "";

  const liveTaskById = new Map<string, Row>();
  for (const r of cachedTaskRows) liveTaskById.set(str(r.id), r);
  const liveNoteById = new Map<string, Row>();
  for (const r of cachedNoteRows) liveNoteById.set(str(r.id), r);

  const prevMs = cached.prev_occurrence_at ? parseIso(cached.prev_occurrence_at) : Number.NaN;
  const genMs = hasGeneratedAt ? parseIso(generatedAt) : Number.NaN;
  const doneCutoffMs = Number.isFinite(prevMs) ? prevMs : genMs;
  const prevLabel = formatPrevLabel(cached.prev_occurrence_at, tz);

  const openTasks: TaskView[] = [];
  const openTaskIds = new Set<string>();
  const doneSinceLast: TaskView[] = [];
  const doneTaskIds = new Set<string>();
  const taskReasons: Record<string, MeetingTaskReason> = {};

  const addDone = (row: Row, reason: string) => {
    const id = str(row.id);
    if (doneTaskIds.has(id) || doneSinceLast.length >= 5) return;
    doneTaskIds.add(id);
    doneSinceLast.push(view(row));
    taskReasons[id] = { reason, edge: "series" };
  };

  // 1. Hydrate cached open_tasks: keep open work non-RSVP; promote newly completed series tasks to done_since_last.
  for (const entry of cached.open_tasks) {
    const row = liveTaskById.get(entry.id);
    if (!row) continue;
    const status = str(row.status);
    if (ACTIVE.includes(status)) {
      const { task } = toTaskView(row, settings, today, nowMs);
      openTasks.push(task);
      openTaskIds.add(task.id);
      const quote = entry.quote || firstQuoteFromRow(row);
      taskReasons[task.id] = {
        reason: entry.reason || "Linked to this meeting",
        ...(quote ? { quote } : {}),
        ...(entry.edge ? { edge: entry.edge } : {}),
      };
    } else if (status === "completed") {
      const isSeries = entry.edge === "series" || hasSeriesProvenance(row, seriesKey, seriesSourceSet);
      // Compare completed_at against prev_occurrence_at (falling back to generated_at when prev_occurrence_at is absent).
      if (isSeries && completedAfterPrev(str(row.completed_at), doneCutoffMs, false)) {
        addDone(row, prevLabel ? `Completed since ${prevLabel}` : "Completed since last session");
      }
    }
  }

  // 2. Hydrate cached done_since_last: keep ONLY completed work non-RSVP tasks.
  for (const entry of cached.done_since_last) {
    const row = liveTaskById.get(entry.id);
    if (!row || str(row.status) !== "completed") continue;
    addDone(row, entry.reason || (prevLabel ? `Completed since ${prevLabel}` : "Completed since last session"));
  }

  // 3. Overlay live description Jira/PR refs against ALL open work non-RSVP tasks.
  const jiraSites = hasDescRefs
    ? buildJiraSiteMap(settings, [...descRefTaskRows, ...deltaTaskRows, ...cachedTaskRows])
    : new Map<string, Set<string>>();
  if (hasDescRefs) {
    for (const row of descRefTaskRows) {
      const id = str(row.id);
      if (openTaskIds.has(id)) continue;
      const matchedRef = matchTaskToDescriptionRefs(row, descRefs, jiraSites);
      if (!matchedRef) continue;
      const { task } = toTaskView(row, settings, today, nowMs);
      openTasks.push(task);
      openTaskIds.add(id);
      const quote = firstQuoteFromRow(row);
      taskReasons[id] = {
        reason: `Mentioned in calendar description (${matchedRef})`,
        ...(quote ? { quote } : {}),
        edge: "ref",
      };
    }
  }

  // 4. Overlay post-refresh delta tasks (julianday(updated_at) > julianday(generated_at)).
  for (const row of deltaTaskRows) {
    const id = str(row.id);
    const status = str(row.status);
    if (status === "completed") {
      if (
        !doneTaskIds.has(id) &&
        hasSeriesProvenance(row, seriesKey, seriesSourceSet) &&
        completedAfterPrev(str(row.completed_at), doneCutoffMs, false)
      ) {
        addDone(row, prevLabel ? `Completed since ${prevLabel}` : "Completed since last session");
      }
      continue;
    }
    if (!ACTIVE.includes(status) || openTaskIds.has(id)) continue;

    if (hasSeriesProvenance(row, seriesKey, seriesSourceSet)) {
      const { task } = toTaskView(row, settings, today, nowMs);
      openTasks.push(task);
      openTaskIds.add(id);
      const meta = seriesEvidenceMeta(row, seriesKey, seriesSourceSet, latestSeriesSource);
      taskReasons[id] = { ...meta, edge: "series" };
      continue;
    }

    const matchedRef = hasDescRefs ? matchTaskToDescriptionRefs(row, descRefs, jiraSites) : null;
    if (matchedRef) {
      const { task } = toTaskView(row, settings, today, nowMs);
      openTasks.push(task);
      openTaskIds.add(id);
      const quote = firstQuoteFromRow(row);
      taskReasons[id] = {
        reason: `Mentioned in calendar description (${matchedRef})`,
        ...(quote ? { quote } : {}),
        edge: "ref",
      };
      continue;
    }

    const waitHit = matchAttendeeField(str(row.waiting_on_me), attendees, self);
    const reqHit = waitHit ? null : matchAttendeeField(str(row.requester), attendees, self);
    const attHit = waitHit ?? reqHit;
    if (attHit && (!attendees.isLargeCall || taskMatchesProject(str(row.project), effectiveProject))) {
      const { task } = toTaskView(row, settings, today, nowMs);
      openTasks.push(task);
      openTaskIds.add(id);
      const quote = firstQuoteFromRow(row);
      taskReasons[id] = {
        reason: waitHit ? `${waitHit} is waiting on you` : `Requested by ${attHit}`,
        ...(quote ? { quote } : {}),
        edge: "attendee",
      };
    }
  }

  // 5. Hydrate cached waiting_on_others (dropping closed) + post-refresh delta waiting notes.
  const waitingOnOthers: WaitingItem[] = [];
  const waitingIds = new Set<string>();
  const waitingReasons: Record<string, string> = {};

  for (const entry of cached.waiting_on_others) {
    const row = liveNoteById.get(entry.id);
    if (!row || str(row.type) !== "waiting") continue;
    const id = str(row.id);
    waitingIds.add(id);
    waitingOnOthers.push({
      id,
      title: str(row.title),
      who: str(row.who),
      due: row.due === null || row.due === undefined ? null : str(row.due) || null,
      link: str(row.link),
    });
    if (entry.reason) waitingReasons[id] = entry.reason;
  }

  for (const row of deltaWaitingRows) {
    const id = str(row.id);
    if (waitingIds.has(id)) continue;
    const isSeries = hasSeriesProvenance(row, seriesKey, seriesSourceSet);
    const attHit = isSeries ? null : matchAttendeeField(str(row.who), attendees, self);
    const largeOk =
      !attendees.isLargeCall ||
      (projectConcept !== null && conceptMatches(tokenize(str(row.title)), projectConcept)) ||
      (hasDescRefs && hasAnyRefs(extractRefs(str(row.title))) && hasRefOverlap(extractRefs(str(row.title)), descRefs));
    if (!isSeries && !(attHit && largeOk)) continue;
    waitingIds.add(id);
    waitingOnOthers.push({
      id,
      title: str(row.title),
      who: str(row.who),
      due: row.due === null || row.due === undefined ? null : str(row.due) || null,
      link: str(row.link),
    });
    const ev = parseEvidenceEntries(row.evidence_json)[0];
    waitingReasons[id] = ev?.why || (isSeries ? "From this series" : `Waiting on ${attHit}`);
  }

  // 6. Hydrate cached FYI notes (dropping closed).
  const notes: NoteView[] = [];
  for (const entry of cached.notes) {
    const row = liveNoteById.get(entry.id);
    const type = str(row?.type);
    if (!row || !VALID_NOTE_TYPES.has(type)) continue;
    notes.push({
      id: str(row.id),
      type: type as NoteType,
      title: str(row.title),
      link: str(row.link),
      first_seen: str(row.first_seen),
    });
  }

  // Cap post-overlay commitments & waiting items to keep the 30-second walk-in brief concise.
  const cappedOpenTasks = openTasks.slice(0, 8);
  const cappedWaiting = waitingOnOthers.slice(0, 5);
  const cappedOpenIds = new Set(cappedOpenTasks.map((t) => t.id));
  const cappedWaitingIds = new Set(cappedWaiting.map((w) => w.id));

  // 7. Filter prep_bullets to prevent leaking personal/cancelled/deleted task/waiting IDs.
  const validTaskIds = new Set([...cappedOpenIds, ...doneTaskIds]);
  const prepBullets = filterPrepBullets(cached.prep_bullets, validTaskIds, cappedWaitingIds);

  return {
    query: eventTitle,
    event: {
      id: eventKey,
      title: eventTitle,
      start: eventStart,
      end: eventEnd,
      day: eventStart.slice(0, 10),
      all_day: Boolean(payload.all_day) || eventStart.length === 10,
      rsvp: asText(payload.my_rsvp),
      organizer: asText(payload.organizer),
      attendees: parseStringArray(payload.attendees),
      link: asText(payload.link),
      meet_link: asText(payload.meet_link),
      location: asText(payload.location),
      project: cached.project || matchedProject?.shorthand || matchedProject?.name || "",
      series_docs: cached.series_docs,
    },
    series_meetings: seriesMeetings,
    meetings: relatedMeetings,
    open_tasks: cappedOpenTasks,
    recently_closed_tasks: [],
    waiting_on_others: cappedWaiting,
    notes,
    personal_notes: filterPersonalNotes(personalNoteRows, personalQuery, 5),
    upcoming_meetings: [],
    brief_mode: briefMode,
    prep_bullets: prepBullets,
    task_reasons: taskReasons,
    waiting_reasons: waitingReasons,
    done_since_last: doneSinceLast,
  };
}

function hasRefOverlap(a: ExtractedRefs, b: ExtractedRefs): boolean {
  for (const r of a.prRefs) if (b.prRefs.has(r)) return true;
  for (const r of a.qualifiedJira) {
    if (b.qualifiedJira.has(r) || b.bareJira.has(jiraKeyOfBrowse(r))) return true;
  }
  for (const r of a.bareJira) {
    if (b.bareJira.has(r)) return true;
    for (const q of b.qualifiedJira) if (jiraKeyOfBrowse(q) === r) return true;
  }
  return false;
}

// ---- Bounded Cache-Miss Fallback (Edges 1-4, NO full-table transcript pagination loop) ----

function buildTitleLikeClauses(normTitles: readonly string[]): { sql: string; args: string[] } | null {
  const groups: string[] = [];
  const args: string[] = [];
  for (const nt of new Set(normTitles)) {
    const words = nt
      .split(" ")
      .filter((w) => w.length >= 2)
      .sort((a, b) => b.length - a.length)
      .slice(0, 3);
    if (!words.length) continue;
    groups.push(`(${words.map(() => "lower(title) LIKE ? ESCAPE '\\'").join(" AND ")})`);
    for (const w of words) args.push(`%${escapeLike(w)}%`);
  }
  return groups.length ? { sql: groups.join(" OR "), args } : null;
}

function buildAdHocLikeClauses(topicConcepts: readonly Concept[]): { sql: string; args: string[] } | null {
  const terms = new Set<string>();
  for (const concept of topicConcepts) {
    for (const syn of concept) {
      if (syn.length >= 2) terms.add(syn);
      if (syn === "show" || syn === "tell") terms.add("s&t");
    }
  }
  const list = [...terms].slice(0, 12);
  if (!list.length) return null;
  return {
    sql: list.map(() => "lower(title) LIKE ? ESCAPE '\\'").join(" OR "),
    args: list.map((t) => `%${escapeLike(t)}%`),
  };
}

async function buildLiveMeetingContext(
  ws: Db,
  settings: Settings,
  eventKey: string,
  selectedRow: Row,
  payload: Record<string, unknown>,
  seriesKey: string,
  has0019: boolean,
  matchedProject: ProjectConfig | null,
  topicConcepts: readonly Concept[],
  nowMs: number,
): Promise<MeetingContextBundle> {
  const eventTitle = asText(payload.title);
  const eventStart = asText(payload.start);
  const eventEnd = asText(payload.end);
  const eventContainer = str(selectedRow.container);
  const eventThread = str(selectedRow.thread_id);
  const eventSeriesBase = eventThread ? baseSeriesId(eventThread) : "";
  const eventTs = str(selectedRow.item_timestamp);
  const eventMs = parseIso(eventTs);
  const eventDay = eventStart.slice(0, 10) || eventTs.slice(0, 10);
  const selectedActive = asText(payload.status) !== "cancelled" && asText(payload.my_rsvp) !== "declined";
  const tz = settings.user.timezone;
  const today = dayIn(nowMs, tz);
  const projectConcept: Concept | null = matchedProject
    ? (queryConcepts(matchedProject.shorthand || matchedProject.name, settings)[0] ?? null)
    : null;
  const personalQuery = topicConcepts.length
    ? topicConcepts.map((c) => c[0] ?? "").join(" ")
    : matchedProject?.name || eventTitle;

  const selectedCalRow: CalEventRow = {
    source_key: eventKey,
    container: eventContainer,
    thread_id: eventThread,
    base_series: eventSeriesBase,
    item_timestamp: eventTs,
    title: eventTitle,
    norm_title: normalizeMeetingTitle(eventTitle),
    day: eventStart.slice(0, 10),
    utc_day: eventTs.slice(0, 10),
    status: asText(payload.status),
    my_rsvp: asText(payload.my_rsvp),
    attached_doc_ids: parseStringArray(payload.attached_doc_ids),
    attached_docs: parseStringArray(payload.attached_docs),
  };

  // Batch A: series calendar occurrences + open/completed work tasks + open notes + directory + personal notes + (a) calendar_series_id transcripts.
  const batchA: Stmt[] = [];
  const idxA: Record<string, number> = {};
  const addA = (name: string, stmt: Stmt) => {
    idxA[name] = batchA.length;
    batchA.push(stmt);
  };

  if (selectedActive && eventContainer.trim() && eventSeriesBase) {
    addA("seriesCal", {
      sql: `SELECT source_key, container, thread_id, item_timestamp,
                   json_extract(payload_json, '$.title') AS title,
                   json_extract(payload_json, '$.start') AS start,
                   json_extract(payload_json, '$.status') AS status,
                   json_extract(payload_json, '$.my_rsvp') AS my_rsvp,
                   json_extract(payload_json, '$.attached_doc_ids') AS doc_ids,
                   json_extract(payload_json, '$.attached_docs') AS docs
            FROM raw_items
            WHERE source_type = 'calendar' AND ${CURRENT_CALENDAR} AND json_valid(payload_json)
              AND container = ?
              AND (source_key = ? OR thread_id = ? OR thread_id LIKE ? ESCAPE '\\')
            ORDER BY julianday(item_timestamp) DESC LIMIT 60`,
      args: [eventContainer, eventKey, eventSeriesBase, `${escapeLike(eventSeriesBase)}_R%`],
    });
  }

  addA("openTasks", {
    sql: `SELECT * FROM tasks
          WHERE status IN (${ACTIVE.map(() => "?").join(",")}) AND ${WORK_NON_RSVP_SQL}
          ORDER BY julianday(updated_at) DESC LIMIT 300`,
    args: ACTIVE,
  });

  if (eventSeriesBase) {
    addA("completedTasks", {
      sql: `SELECT * FROM tasks
            WHERE status = 'completed' AND ${WORK_NON_RSVP_SQL}
              AND julianday(completed_at) >= julianday(?)
            ORDER BY julianday(completed_at) DESC LIMIT 100`,
      args: [new Date(nowMs - 90 * 86_400_000).toISOString()],
    });
  }

  addA("openNotes", {
    sql: `SELECT id, type, title, who, due, link, first_seen, sources_json${has0019 ? ", evidence_json" : ""}
          FROM notes WHERE closed_at IS NULL
          ORDER BY julianday(first_seen) DESC LIMIT 120`,
  });

  addA("chatUsers", { sql: "SELECT value FROM sync_state WHERE key = 'chat_users'" });
  addA("gmailDir", {
    sql: `SELECT json_extract(payload_json, '$.from') AS f,
                 json_extract(payload_json, '$.to') AS t,
                 json_extract(payload_json, '$.cc') AS c
          FROM raw_items WHERE source_type = 'gmail' AND json_valid(payload_json)
          ORDER BY item_timestamp DESC LIMIT 150`,
  });
  addA("calDir", {
    sql: `SELECT json_extract(payload_json, '$.organizer') AS org,
                 json_extract(payload_json, '$.organizer_email') AS org_email,
                 json_extract(payload_json, '$.attendee_records') AS recs
          FROM raw_items WHERE source_type = 'calendar' AND ${CURRENT_CALENDAR} AND json_valid(payload_json)
          ORDER BY item_timestamp DESC LIMIT 100`,
  });
  addA("personalNotes", {
    sql: "SELECT * FROM personal_notes ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT 100",
  });

  if (has0019 && seriesKey) {
    addA("seriesTranscriptsByIndex", {
      sql: `SELECT file_id, title, modified_time, extracted_yaml
            FROM transcripts
            WHERE calendar_series_id = ? AND status != 'auto_skipped'
            ORDER BY modified_time DESC LIMIT 12`,
      args: [seriesKey],
    });
  }

  const resA = await ws.many(batchA);
  const rowsA = (name: string): Row[] => (idxA[name] !== undefined ? (resA[idxA[name]] ?? []) : []);

  const seriesCalRaw = rowsA("seriesCal").map(toCalEventRow);
  const openTaskRows = rowsA("openTasks");
  const completedTaskRows = rowsA("completedTasks");
  const openNoteRows = rowsA("openNotes");
  const chatUsersRaw = str(rowsA("chatUsers")[0]?.value);
  const gmailDirRows = rowsA("gmailDir");
  const calDirRows = rowsA("calDir");
  const personalNoteRows = rowsA("personalNotes");
  const indexedSeriesTranscriptRows = rowsA("seriesTranscriptsByIndex");

  // Past/current active occurrences of this event or series.
  const seriesOccurrences: CalEventRow[] = [];
  if (selectedActive && eventContainer.trim()) {
    const pool = eventSeriesBase ? seriesCalRaw : [selectedCalRow];
    for (const c of pool) {
      if (c.container !== eventContainer) continue;
      if (c.status === "cancelled" || c.my_rsvp === "declined") continue;
      const cMs = parseIso(c.item_timestamp);
      if (!Number.isFinite(cMs) || cMs > nowMs) continue;
      const isSelf = c.source_key === eventKey;
      const isPriorSeries =
        Boolean(eventSeriesBase) && c.base_series === eventSeriesBase && Number.isFinite(eventMs) && cMs < eventMs;
      if (isSelf || isPriorSeries) seriesOccurrences.push(c);
    }
  }
  seriesOccurrences.sort((a, b) => parseIso(b.item_timestamp) - parseIso(a.item_timestamp));

  // Collect candidate attached_doc_ids across selected event + past series occurrences.
  const candidateDocIds = new Set<string>();
  for (const id of selectedCalRow.attached_doc_ids) if (DOC_ID.test(id)) candidateDocIds.add(id);
  for (const occ of seriesOccurrences) {
    for (const id of occ.attached_doc_ids) if (DOC_ID.test(id)) candidateDocIds.add(id);
  }
  const docIdList = [...candidateDocIds].slice(0, 40);

  // Identify pre-backfill series occurrences lacking attached_doc_ids.
  const preBackfillOccs = seriesOccurrences.filter((occ) => occ.attached_doc_ids.length === 0 && occ.norm_title);

  // Batch B: bounded doc ownership + Part (b) transcripts by file_id + bounded same-day collision + Part (c) title fallback LIMIT 20.
  const batchB: Stmt[] = [];
  const idxB: Record<string, number> = {};
  const addB = (name: string, stmt: Stmt) => {
    idxB[name] = batchB.length;
    batchB.push(stmt);
  };

  if (docIdList.length) {
    addB("docOwnerRows", {
      sql: `SELECT source_key, container, thread_id,
                   json_extract(payload_json, '$.attached_doc_ids') AS doc_ids
            FROM raw_items
            WHERE source_type = 'calendar' AND ${CURRENT_CALENDAR} AND json_valid(payload_json)
              AND (${docIdList.map(() => "payload_json LIKE ? ESCAPE '\\'").join(" OR ")})
            LIMIT 100`,
      args: docIdList.map((id) => `%"${escapeLike(id)}"%`),
    });
    addB("attachedTranscripts", {
      sql: `SELECT file_id, title, modified_time, extracted_yaml
            FROM transcripts
            WHERE file_id IN (${docIdList.map(() => "?").join(",")}) AND status != 'auto_skipped'`,
      args: docIdList,
    });
  }

  if (preBackfillOccs.length) {
    const days = preBackfillOccs
      .flatMap((o) => [o.day, o.utc_day])
      .filter((d) => ISO_DAY.test(d))
      .sort();
    const minDay = days[0];
    const maxDay = days.at(-1);
    if (minDay && maxDay) {
      addB("collisionCal", {
        sql: `SELECT source_key, container, thread_id, item_timestamp,
                     json_extract(payload_json, '$.title') AS title,
                     json_extract(payload_json, '$.start') AS start,
                     json_extract(payload_json, '$.status') AS status,
                     json_extract(payload_json, '$.my_rsvp') AS my_rsvp
              FROM raw_items
              WHERE source_type = 'calendar' AND ${CURRENT_CALENDAR} AND json_valid(payload_json)
                AND item_timestamp >= date(?, '-1 day') AND item_timestamp <= date(?, '+2 days')
              LIMIT 120`,
        args: [minDay, maxDay],
      });
    }
    const likeClause = buildTitleLikeClauses(preBackfillOccs.map((o) => o.norm_title));
    if (likeClause) {
      addB("fallbackTitleTranscripts", {
        sql: `SELECT file_id, title, modified_time, extracted_yaml
              FROM transcripts
              WHERE status != 'auto_skipped' AND (${likeClause.sql})
              ORDER BY modified_time DESC LIMIT 20`,
        args: likeClause.args,
      });
    }
  }

  const resB = batchB.length ? await ws.many(batchB) : [];
  const rowsB = (name: string): Row[] => (idxB[name] !== undefined ? (resB[idxB[name]] ?? []) : []);

  // Build doc ownership map from bounded owner rows + series occurrences.
  const selectedSeriesTag = seriesKey || `${eventContainer || "primary"}|${eventKey}`;
  const docOwners = new Map<string, { events: Set<string>; series: Set<string> }>();
  const registerOwner = (sourceKey: string, container: string, threadId: string, docIds: readonly string[]) => {
    const tag = canonicalSeriesKey(threadId, container) || `${container.trim() || "primary"}|${sourceKey}`;
    for (const id of docIds) {
      if (!DOC_ID.test(id)) continue;
      let owner = docOwners.get(id);
      if (!owner) {
        owner = { events: new Set(), series: new Set() };
        docOwners.set(id, owner);
      }
      owner.events.add(sourceKey);
      owner.series.add(tag);
    }
  };
  for (const r of rowsB("docOwnerRows")) {
    registerOwner(str(r.source_key), str(r.container), str(r.thread_id), parseStringArray(r.doc_ids));
  }
  registerOwner(
    selectedCalRow.source_key,
    selectedCalRow.container,
    selectedCalRow.thread_id,
    selectedCalRow.attached_doc_ids,
  );
  for (const occ of seriesOccurrences) {
    registerOwner(occ.source_key, occ.container, occ.thread_id, occ.attached_doc_ids);
  }

  // Detect shared series running docs (attached to >1 occurrence of this series only).
  const seriesDocIds = new Set<string>();
  const seriesDocFallbackTitle = new Map<string, string>();
  if (selectedActive && eventSeriesBase) {
    const nonGeminiName = (docs: string[]) =>
      docs.find((name) => name && !/^notes by gemini$/i.test(name.trim()) && !DOC_ID.test(name.trim())) ?? "";
    for (const cal of [selectedCalRow, ...seriesOccurrences]) {
      for (const id of cal.attached_doc_ids) {
        const owner = docOwners.get(id);
        if (owner && owner.events.size > 1 && owner.series.size === 1 && owner.series.has(selectedSeriesTag)) {
          seriesDocIds.add(id);
          const label = nonGeminiName(cal.attached_docs);
          if (label && !seriesDocFallbackTitle.has(id)) seriesDocFallbackTitle.set(id, label);
        }
      }
    }
  }

  // Build titleDaySeries collision map for pre-backfill occurrences.
  const titleDaySeries = new Map<string, Set<string>>();
  for (const r of rowsB("collisionCal")) {
    const c = toCalEventRow(r);
    if (c.status === "cancelled" || c.my_rsvp === "declined" || !c.norm_title) continue;
    const tag = canonicalSeriesKey(c.thread_id, c.container) || `${c.container || "primary"}|${c.source_key}`;
    for (const d of new Set([c.day, c.utc_day])) {
      if (!ISO_DAY.test(d)) continue;
      let set = titleDaySeries.get(`${c.norm_title}|${d}`);
      if (!set) {
        set = new Set();
        titleDaySeries.set(`${c.norm_title}|${d}`, set);
      }
      set.add(tag);
    }
  }

  const uniqueDocToOcc = new Map<string, CalEventRow>();
  const fallbackOccByKey = new Map<string, CalEventRow>();
  for (const occ of seriesOccurrences) {
    let hasUniqueId = false;
    for (const id of occ.attached_doc_ids) {
      const owner = docOwners.get(id);
      if (owner && owner.events.size === 1 && owner.events.has(occ.source_key)) {
        uniqueDocToOcc.set(id, occ);
        hasUniqueId = true;
      }
    }
    if (!hasUniqueId && occ.norm_title) {
      for (const d of new Set([occ.day, occ.utc_day])) {
        if (!ISO_DAY.test(d)) continue;
        const key = `${occ.norm_title}|${d}`;
        const competing = titleDaySeries.get(key);
        if (!competing || (competing.size === 1 && competing.has(selectedSeriesTag))) {
          fallbackOccByKey.set(key, occ);
        }
      }
    }
  }

  // Merge Parts (a), (b), and (c) into seriesMeetings + resolve seriesDocTitles.
  const seriesDocTitles = new Map<string, string>();
  const seriesByFileId = new Map<string, { m: MeetingMemory; ts: number }>();

  // Part (b): transcripts by attached_doc_ids.
  for (const row of rowsB("attachedTranscripts")) {
    const fileId = str(row.file_id);
    const rawTitle = str(row.title);
    if (seriesDocIds.has(fileId)) {
      if (titleDateStamps(rawTitle).length) seriesDocIds.delete(fileId);
      else seriesDocTitles.set(fileId, rawTitle);
      continue;
    }
    const directOcc = uniqueDocToOcc.get(fileId);
    if (directOcc && titleDateMatchesDay(rawTitle, directOcc.day, directOcc.utc_day)) {
      const parsed = parseMeetingYaml(fileId, rawTitle, str(row.modified_time), str(row.extracted_yaml));
      if (!parsed.date && ISO_DAY.test(directOcc.day)) parsed.date = directOcc.day;
      seriesByFileId.set(fileId, { m: parsed, ts: parseIso(directOcc.item_timestamp) });
    }
  }

  // Part (a): transcripts indexed via calendar_series_id.
  for (const row of indexedSeriesTranscriptRows) {
    const fileId = str(row.file_id);
    if (seriesDocIds.has(fileId) || seriesByFileId.has(fileId)) continue;
    const rawTitle = str(row.title);
    const parsed = parseMeetingYaml(fileId, rawTitle, str(row.modified_time), str(row.extracted_yaml));
    if (parsed.date && eventDay && parsed.date > eventDay) continue;
    const ts = parsed.date ? parseIso(parsed.date) : parseIso(str(row.modified_time));
    seriesByFileId.set(fileId, { m: parsed, ts: Number.isFinite(ts) ? ts : 0 });
  }

  // Part (c): bounded title fallback LIMIT 20 for pre-backfill series occurrences.
  for (const row of rowsB("fallbackTitleTranscripts")) {
    const fileId = str(row.file_id);
    if (seriesDocIds.has(fileId) || seriesByFileId.has(fileId)) continue;
    const rawTitle = str(row.title);
    const parsed = parseMeetingYaml(fileId, rawTitle, str(row.modified_time), str(row.extracted_yaml));
    const normT = normalizeMeetingTitle(rawTitle);
    const fbOcc = normT && parsed.date ? fallbackOccByKey.get(`${normT}|${parsed.date}`) : undefined;
    if (fbOcc && titleDateMatchesDay(rawTitle, fbOcc.day, fbOcc.utc_day)) {
      seriesByFileId.set(fileId, { m: parsed, ts: parseIso(fbOcc.item_timestamp) });
    }
  }

  const seriesDocs: SeriesDoc[] = [...seriesDocIds]
    .filter((id) => DOC_ID.test(id))
    .map((id) => ({
      file_id: id,
      title: seriesDocTitles.get(id) || seriesDocFallbackTitle.get(id) || "Shared series notes",
      link: `https://docs.google.com/document/d/${id}`,
    }));

  const rawSeriesMeetings = [...seriesByFileId.values()]
    .sort((a, b) => b.ts - a.ts || b.m.date.localeCompare(a.m.date))
    .map((x) => x.m);
  const seriesMeetingCandidates = dedupeMeetings(rawSeriesMeetings).slice(0, 5);

  // Derive prev_occurrence_at for done_since_last.
  const priorOcc = seriesOccurrences.find(
    (o) => o.source_key !== eventKey && Number.isFinite(eventMs) && parseIso(o.item_timestamp) < eventMs,
  );
  const prevOccurrenceAt = priorOcc?.item_timestamp || seriesMeetingCandidates[0]?.date || "";
  const prevMs = prevOccurrenceAt ? parseIso(prevOccurrenceAt) : Number.NaN;
  const prevLabel = formatPrevLabel(prevOccurrenceAt, tz);

  // Build Person Directory, Attendees, and Description Refs.
  const directory = buildPersonDirectory(gmailDirRows, calDirRows, chatUsersRaw, settings, payload);
  const attendees = extractEventAttendees(payload, settings, directory);
  const self = buildSelfIdentity(settings);
  const descRefs = extractRefs(buildDescriptionRefText(payload, seriesDocs));
  const hasDescRefs = hasAnyRefs(descRefs);
  const jiraSites = hasDescRefs ? buildJiraSiteMap(settings, openTaskRows) : new Map<string, Set<string>>();

  const seriesSourceSet = new Set(seriesMeetingCandidates.map((m) => `transcript:${m.file_id}`));
  const latestSeriesSource = seriesMeetingCandidates[0] ? `transcript:${seriesMeetingCandidates[0].file_id}` : "";

  // ---- Apply Hard Edges 1, 2, 3 ----
  type ScoredTask = { task: TaskView; edgeRank: number; sort: (string | number)[]; reason: MeetingTaskReason };
  const hardTasks: ScoredTask[] = [];
  const taskReasons: Record<string, MeetingTaskReason> = {};

  for (const row of openTaskRows) {
    const id = str(row.id);
    const { task, sort } = toTaskView(row, settings, today, nowMs);

    // Edge 1: Series Provenance
    if (hasSeriesProvenance(row, seriesKey, seriesSourceSet)) {
      const meta = seriesEvidenceMeta(row, seriesKey, seriesSourceSet, latestSeriesSource);
      hardTasks.push({ task, edgeRank: 0, sort, reason: { ...meta, edge: "series" } });
      continue;
    }

    // Edge 3: Explicit Jira/PR refs in calendar description
    const matchedRef = hasDescRefs ? matchTaskToDescriptionRefs(row, descRefs, jiraSites) : null;
    if (matchedRef) {
      const quote = firstQuoteFromRow(row);
      hardTasks.push({
        task,
        edgeRank: 1,
        sort,
        reason: {
          reason: `Mentioned in calendar description (${matchedRef})`,
          ...(quote ? { quote } : {}),
          edge: "ref",
        },
      });
      continue;
    }

    // Edge 2: Attendee Graph (small <= 5 vs large > 5 / omitted)
    const waitHit = matchAttendeeField(str(row.waiting_on_me), attendees, self);
    const reqHit = waitHit ? null : matchAttendeeField(str(row.requester), attendees, self);
    const attHit = waitHit ?? reqHit;
    if (attHit && (!attendees.isLargeCall || taskMatchesProject(str(row.project), matchedProject))) {
      const quote = firstQuoteFromRow(row);
      hardTasks.push({
        task,
        edgeRank: 2,
        sort,
        reason: {
          reason: waitHit ? `${waitHit} is waiting on you` : `Requested by ${attHit}`,
          ...(quote ? { quote } : {}),
          edge: "attendee",
        },
      });
    }
    void id;
  }

  hardTasks.sort((a, b) => a.edgeRank - b.edgeRank || compareSort(a.sort, b.sort));
  let openTasks = hardTasks.slice(0, 8).map((x) => {
    taskReasons[x.task.id] = x.reason;
    return x.task;
  });

  // Edge 1: Done since last session (completed only, never cancelled, UTC instant comparison).
  const doneSinceLast: TaskView[] = [];
  if (Number.isFinite(prevMs) && (seriesKey || seriesSourceSet.size > 0)) {
    for (const row of completedTaskRows) {
      if (str(row.status) !== "completed") continue;
      if (!hasSeriesProvenance(row, seriesKey, seriesSourceSet)) continue;
      if (!completedAfterPrev(str(row.completed_at), prevMs, false)) continue;
      const t = view(row);
      doneSinceLast.push(t);
      taskReasons[t.id] = {
        reason: prevLabel ? `Completed since ${prevLabel}` : "Completed since last session",
        edge: "series",
      };
      if (doneSinceLast.length >= 5) break;
    }
  }

  // Edges 1 & 2: Open Waiting on Others + Edge 1 FYI Notes.
  const waitingOnOthers: WaitingItem[] = [];
  const waitingReasons: Record<string, string> = {};
  const notes: NoteView[] = [];

  for (const row of openNoteRows) {
    const type = str(row.type);
    const id = str(row.id);
    const isSeries = hasSeriesProvenance(row, seriesKey, seriesSourceSet);

    if (type === "waiting") {
      if (waitingOnOthers.length >= 5) continue;
      if (isSeries) {
        waitingOnOthers.push({
          id,
          title: str(row.title),
          who: str(row.who),
          due: row.due === null || row.due === undefined ? null : str(row.due) || null,
          link: str(row.link),
        });
        const ev = parseEvidenceEntries(row.evidence_json)[0];
        waitingReasons[id] = ev?.why || "From this series";
        continue;
      }
      const attHit = matchAttendeeField(str(row.who), attendees, self);
      const largeOk =
        !attendees.isLargeCall ||
        (projectConcept !== null && conceptMatches(tokenize(str(row.title)), projectConcept)) ||
        (hasDescRefs && hasRefOverlap(extractRefs(str(row.title)), descRefs));
      if (attHit && largeOk) {
        waitingOnOthers.push({
          id,
          title: str(row.title),
          who: str(row.who),
          due: row.due === null || row.due === undefined ? null : str(row.due) || null,
          link: str(row.link),
        });
        const ev = parseEvidenceEntries(row.evidence_json)[0];
        waitingReasons[id] = ev?.why || `Waiting on ${attHit}`;
      }
    } else if (VALID_NOTE_TYPES.has(type) && isSeries && notes.length < 3) {
      notes.push({
        id,
        type: type as NoteType,
        title: str(row.title),
        link: str(row.link),
        first_seen: str(row.first_seen),
      });
    }
  }

  // ---- Edge 4: Strict Ad-Hoc Fallback (ONLY when Edges 1-3 find 0 tasks, 0 waiting, 0 series meetings AND >= 2 topic terms) ----
  let relatedMeetings: MeetingMemory[] = [];
  if (
    openTasks.length === 0 &&
    waitingOnOthers.length === 0 &&
    seriesMeetingCandidates.length === 0 &&
    topicConcepts.length >= 2
  ) {
    const likeClause = buildAdHocLikeClauses(topicConcepts);
    if (likeClause) {
      const adHocRows = await ws.all(
        `SELECT file_id, title, modified_time, extracted_yaml
         FROM transcripts
         WHERE status != 'auto_skipped' AND COALESCE(extracted_yaml, '') != ''
           AND (${likeClause.sql})
         ORDER BY modified_time DESC LIMIT 40`,
        likeClause.args,
      );
      const rankedAdHoc: { m: MeetingMemory; titleHits: number; projectHit: number }[] = [];
      for (const row of adHocRows) {
        const fileId = str(row.file_id);
        if (seriesDocIds.has(fileId)) continue;
        const parsed = parseMeetingYaml(fileId, str(row.title), str(row.modified_time), str(row.extracted_yaml));
        const titleTokens = tokenize(parsed.title);
        const titleHits = matchConcepts(titleTokens, topicConcepts);
        if (titleHits < 2) continue;
        const projectHit = projectConcept && conceptMatches(titleTokens, projectConcept) ? 1 : 0;
        rankedAdHoc.push({ m: parsed, titleHits, projectHit });
      }
      rankedAdHoc.sort(
        (a, b) => b.titleHits - a.titleHits || b.projectHit - a.projectHit || b.m.date.localeCompare(a.m.date),
      );
      relatedMeetings = dedupeMeetings(rankedAdHoc.map((x) => x.m)).slice(0, 2);
    }

    const adHocTasks: { task: TaskView; titleHits: number; totalHits: number; sort: (string | number)[] }[] = [];
    for (const row of openTaskRows) {
      const titleTokens = tokenize(str(row.title));
      const hayTokens = tokenize(`${str(row.title)} ${str(row.notes)} ${str(row.requester)} ${str(row.waiting_on_me)}`);
      const totalHits = matchConcepts(hayTokens, topicConcepts);
      if (totalHits < 2) continue;
      const titleHits = matchConcepts(titleTokens, topicConcepts);
      const { task, sort } = toTaskView(row, settings, today, nowMs);
      adHocTasks.push({ task, titleHits, totalHits, sort });
    }
    adHocTasks.sort((a, b) => b.titleHits - a.titleHits || b.totalHits - a.totalHits || compareSort(a.sort, b.sort));
    openTasks = adHocTasks.slice(0, 3).map((x) => {
      taskReasons[x.task.id] = { reason: "Matches meeting topic", edge: "adhoc" };
      return x.task;
    });
  }

  // Batch-load cleaned Quick/Full note tabs for winning series + related meetings only.
  await attachNoteTabs(ws, [...seriesMeetingCandidates, ...relatedMeetings]);
  const seriesMeetings = dedupeMeetings(seriesMeetingCandidates.filter(hasMemoryContent)).slice(0, 5);

  return {
    query: eventTitle,
    event: {
      id: eventKey,
      title: eventTitle,
      start: eventStart,
      end: eventEnd,
      day: eventStart.slice(0, 10),
      all_day: Boolean(payload.all_day) || eventStart.length === 10,
      rsvp: asText(payload.my_rsvp),
      organizer: asText(payload.organizer),
      attendees: parseStringArray(payload.attendees),
      link: asText(payload.link),
      meet_link: asText(payload.meet_link),
      location: asText(payload.location),
      project: matchedProject?.shorthand || matchedProject?.name || "",
      series_docs: seriesDocs,
    },
    series_meetings: seriesMeetings,
    meetings: relatedMeetings,
    open_tasks: openTasks,
    recently_closed_tasks: [],
    waiting_on_others: waitingOnOthers,
    notes,
    personal_notes: filterPersonalNotes(personalNoteRows, personalQuery, 5),
    upcoming_meetings: [],
    brief_mode: "live",
    prep_bullets: [],
    task_reasons: taskReasons,
    waiting_reasons: waitingReasons,
    done_since_last: doneSinceLast,
  };
}

/**
 * Unified, event-aware Pre-Meeting Brief for an Agenda calendar item.
 * Reads cached `meeting_briefs` with live overlay, or falls back to bounded hard-edge selection (Edges 1-4).
 */
export async function getMeetingContext(ws: Db, settings: Settings, eventKey: string): Promise<MeetingContextBundle> {
  const selectedRow = await ws.one(
    `SELECT source_key, container, thread_id, item_timestamp, payload_json
     FROM raw_items
     WHERE source_key = ? AND source_type = 'calendar' AND ${CURRENT_CALENDAR} AND json_valid(payload_json)`,
    [eventKey],
  );
  if (!selectedRow) throw new HttpError(404, "not_found", "Calendar event not found.");

  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(str(selectedRow.payload_json));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(404, "not_found", "Calendar event data is unreadable.");
    }
    payload = parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(404, "not_found", "Calendar event data is unreadable.");
  }

  const eventTitle = asText(payload.title);
  const eventContainer = str(selectedRow.container);
  const eventThread = str(selectedRow.thread_id);
  const seriesKey = canonicalSeriesKey(eventThread, eventContainer);
  const nowMs = Date.now();
  const matchedProject = findMatchingProject(eventTitle, settings);
  const topicConcepts = extractTopicConcepts(eventTitle, settings, matchedProject);

  // Cached lookup: exact event_key beats canonical series-norm brief_key; never hits a custom sibling row.
  let briefRow: Row | undefined;
  let has0019 = true;
  try {
    briefRow = await ws.one(BRIEF_LOOKUP_SQL, [eventKey, seriesKey || eventKey, eventKey]);
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
    has0019 = false;
  }

  const cached = briefRow ? parseCachedBrief(str(briefRow.brief_json)) : null;
  if (briefRow && cached) {
    return buildCachedMeetingContext(
      ws,
      settings,
      eventKey,
      payload,
      seriesKey,
      briefRow,
      cached,
      matchedProject,
      topicConcepts,
      nowMs,
    );
  }

  return buildLiveMeetingContext(
    ws,
    settings,
    eventKey,
    selectedRow,
    payload,
    seriesKey,
    has0019,
    matchedProject,
    topicConcepts,
    nowMs,
  );
}

// ---- Single-Subrequest Pre-Meeting Brief for Telegram Alerts ----

function buildAlertStmts(eventKey: string, seriesKey: string, has0019: boolean): Stmt[] {
  if (has0019) {
    return [
      { sql: BRIEF_LOOKUP_SQL, args: [eventKey, seriesKey || eventKey, eventKey] },
      {
        sql: `SELECT id, title, project, scope, kind, priority, due_date, requester, waiting_on_me,
                     notes, source_id, sources_json, refs_json, link, evidence_json, updated_at
              FROM tasks
              WHERE status NOT IN ('completed', 'cancelled') AND ${WORK_NON_RSVP_SQL}
              ORDER BY updated_at DESC LIMIT 200`,
      },
      {
        sql: `SELECT id, title, who, due, link, sources_json, evidence_json, first_seen
              FROM notes WHERE type = 'waiting' AND closed_at IS NULL
              ORDER BY first_seen DESC LIMIT 100`,
      },
      {
        sql: `SELECT file_id, title, modified_time, extracted_yaml
              FROM transcripts
              WHERE ? <> '' AND calendar_series_id = ?
                AND status != 'auto_skipped' AND COALESCE(extracted_yaml, '') != ''
              ORDER BY modified_time DESC LIMIT 8`,
        args: [seriesKey, seriesKey],
      },
      {
        sql: `SELECT file_id, title, modified_time, extracted_yaml
              FROM transcripts
              WHERE status != 'auto_skipped' AND COALESCE(extracted_yaml, '') != ''
              ORDER BY modified_time DESC LIMIT 80`,
      },
      { sql: "SELECT value FROM sync_state WHERE key = 'chat_users'" },
    ];
  }
  return [
    {
      sql: `SELECT id, title, project, scope, kind, priority, due_date, requester, waiting_on_me,
                   notes, source_id, sources_json, refs_json, link, updated_at
            FROM tasks
            WHERE status NOT IN ('completed', 'cancelled') AND ${WORK_NON_RSVP_SQL}
            ORDER BY updated_at DESC LIMIT 200`,
    },
    {
      sql: `SELECT id, title, who, due, link, sources_json, first_seen
            FROM notes WHERE type = 'waiting' AND closed_at IS NULL
            ORDER BY first_seen DESC LIMIT 100`,
    },
    {
      sql: `SELECT file_id, title, modified_time, extracted_yaml
            FROM transcripts
            WHERE status != 'auto_skipped' AND COALESCE(extracted_yaml, '') != ''
            ORDER BY modified_time DESC LIMIT 80`,
    },
    { sql: "SELECT value FROM sync_state WHERE key = 'chat_users'" },
  ];
}

/**
 * Single-subrequest (`1 ws.many()`) pre-meeting brief resolver for Telegram reminders.
 * Handles cached AI/deterministic briefs, live overlay, bounded hard-edge fallback, and pre-0019 workspaces cleanly.
 */
export async function getMeetingBriefForAlert(
  ws: Db,
  eventRow: MeetingAlertEvent,
  settings: Settings,
  opts?: { hasMeetingBriefs?: boolean },
): Promise<MeetingAlertBrief> {
  const eventKey = eventRow.source_key;
  const eventContainer = eventRow.container ?? "";
  const eventThread = eventRow.thread_id ?? "";
  const seriesKey = canonicalSeriesKey(eventThread, eventContainer);

  let payload: Record<string, unknown> = eventRow.payload ?? {};
  if (!eventRow.payload && eventRow.payload_json) {
    try {
      const parsed: unknown = JSON.parse(eventRow.payload_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
  }

  const eventTitle = asText(payload.title);
  const matchedProject = findMatchingProject(eventTitle, settings);
  const topicConcepts = extractTopicConcepts(eventTitle, settings, matchedProject);

  let use0019 = opts?.hasMeetingBriefs !== false;
  let results: Row[][];
  try {
    results = await ws.many(buildAlertStmts(eventKey, seriesKey, use0019));
  } catch (err) {
    // Direct callers without pre-probed hasMeetingBriefs degrade cleanly on pre-0019 DBs.
    if (use0019 && opts?.hasMeetingBriefs === undefined && isMissingSchemaError(err)) {
      use0019 = false;
      results = await ws.many(buildAlertStmts(eventKey, seriesKey, false));
    } else {
      throw err;
    }
  }

  let briefRow: Row | undefined;
  let taskRows: Row[];
  let waitingRows: Row[];
  let seriesTranscriptRows: Row[];
  let recentTranscriptRows: Row[];
  let chatUsersRaw: string;

  if (use0019) {
    briefRow = results[0]?.[0];
    taskRows = results[1] ?? [];
    waitingRows = results[2] ?? [];
    seriesTranscriptRows = results[3] ?? [];
    recentTranscriptRows = results[4] ?? [];
    chatUsersRaw = str(results[5]?.[0]?.value);
  } else {
    briefRow = undefined;
    taskRows = results[0] ?? [];
    waitingRows = results[1] ?? [];
    seriesTranscriptRows = [];
    recentTranscriptRows = results[2] ?? [];
    chatUsersRaw = str(results[3]?.[0]?.value);
  }

  // Defense in depth: filter work non-RSVP tasks in JS as well as SQL.
  const openTaskRows = taskRows.filter(
    (r) =>
      str(r.scope).toLowerCase() !== "personal" &&
      !isRsvpTask({ kind: str(r.kind), source_id: r.source_id === null ? null : str(r.source_id) }),
  );
  const openTaskById = new Map<string, Row>(openTaskRows.map((r) => [str(r.id), r]));
  const openWaitingById = new Map<string, Row>(waitingRows.map((r) => [str(r.id), r]));

  const transcriptById = new Map<string, MeetingMemory>();
  for (const r of [...seriesTranscriptRows, ...recentTranscriptRows]) {
    const fileId = str(r.file_id);
    if (transcriptById.has(fileId)) continue;
    transcriptById.set(fileId, parseMeetingYaml(fileId, str(r.title), str(r.modified_time), str(r.extracted_yaml)));
  }

  const directory = buildPersonDirectory([], [], chatUsersRaw, settings, payload);
  const attendees = extractEventAttendees(payload, settings, directory);
  const self = buildSelfIdentity(settings);
  const cached = briefRow ? parseCachedBrief(str(briefRow.brief_json)) : null;
  const descRefs = extractRefs(buildDescriptionRefText(payload, cached?.series_docs ?? []));
  const hasDescRefs = hasAnyRefs(descRefs);
  const jiraSites = hasDescRefs ? buildJiraSiteMap(settings, openTaskRows) : new Map<string, Set<string>>();

  // ---- Branch 1: Cached Brief Hit with Live Overlay ----
  if (briefRow && cached) {
    const mode: "ai" | "deterministic" = str(briefRow.mode) === "ai" ? "ai" : "deterministic";
    const generatedAt = str(briefRow.generated_at);
    const genMs = generatedAt ? parseIso(generatedAt) : Number.NaN;
    const effectiveProject =
      matchedProject ??
      settings.projects.find(
        (p) =>
          p.shorthand.toLowerCase() === cached.project.toLowerCase() ||
          p.name.toLowerCase() === cached.project.toLowerCase(),
      ) ??
      null;
    const projectConcept: Concept | null = effectiveProject
      ? (queryConcepts(effectiveProject.shorthand || effectiveProject.name, settings)[0] ?? null)
      : null;

    const seriesSourceSet = new Set(cached.series_meeting_ids.map((id) => `transcript:${id}`));
    const latestSeriesSource = cached.series_meeting_ids[0] ? `transcript:${cached.series_meeting_ids[0]}` : "";

    const openTasks: { id: string; title: string; reason: string }[] = [];
    const openTaskIds = new Set<string>();
    for (const entry of cached.open_tasks) {
      const live = openTaskById.get(entry.id);
      if (!live) continue;
      openTaskIds.add(entry.id);
      openTasks.push({ id: entry.id, title: str(live.title), reason: entry.reason });
    }

    // Overlay live description refs + post-refresh delta tasks.
    for (const row of openTaskRows) {
      const id = str(row.id);
      if (openTaskIds.has(id)) continue;
      const matchedRef = hasDescRefs ? matchTaskToDescriptionRefs(row, descRefs, jiraSites) : null;
      if (matchedRef) {
        openTaskIds.add(id);
        openTasks.push({ id, title: str(row.title), reason: `Mentioned in description (${matchedRef})` });
        continue;
      }
      const updMs = parseIso(str(row.updated_at));
      if (!Number.isFinite(genMs) || !Number.isFinite(updMs) || updMs <= genMs) continue;
      if (hasSeriesProvenance(row, seriesKey, seriesSourceSet)) {
        const meta = seriesEvidenceMeta(row, seriesKey, seriesSourceSet, latestSeriesSource);
        openTaskIds.add(id);
        openTasks.push({ id, title: str(row.title), reason: meta.reason });
        continue;
      }
      const waitHit = matchAttendeeField(str(row.waiting_on_me), attendees, self);
      const reqHit = waitHit ? null : matchAttendeeField(str(row.requester), attendees, self);
      const attHit = waitHit ?? reqHit;
      if (attHit && (!attendees.isLargeCall || taskMatchesProject(str(row.project), effectiveProject))) {
        openTaskIds.add(id);
        openTasks.push({
          id,
          title: str(row.title),
          reason: waitHit ? `${waitHit} is waiting on you` : `Requested by ${attHit}`,
        });
      }
    }

    const waitingOut: { id: string; title: string; who: string; reason: string }[] = [];
    const waitingIds = new Set<string>();
    for (const entry of cached.waiting_on_others) {
      const live = openWaitingById.get(entry.id);
      if (!live) continue;
      waitingIds.add(entry.id);
      waitingOut.push({ id: entry.id, title: str(live.title), who: str(live.who), reason: entry.reason });
    }
    if (Number.isFinite(genMs)) {
      for (const row of waitingRows) {
        const id = str(row.id);
        if (waitingIds.has(id)) continue;
        const seenMs = parseIso(str(row.first_seen));
        if (!Number.isFinite(seenMs) || seenMs <= genMs) continue;
        const isSeries = hasSeriesProvenance(row, seriesKey, seriesSourceSet);
        const attHit = isSeries ? null : matchAttendeeField(str(row.who), attendees, self);
        const largeOk =
          !attendees.isLargeCall ||
          (projectConcept !== null && conceptMatches(tokenize(str(row.title)), projectConcept)) ||
          (hasDescRefs && hasRefOverlap(extractRefs(str(row.title)), descRefs));
        if (!isSeries && !(attHit && largeOk)) continue;
        waitingIds.add(id);
        waitingOut.push({
          id,
          title: str(row.title),
          who: str(row.who),
          reason: isSeries ? "From this series" : `Waiting on ${attHit}`,
        });
      }
    }

    const latestMeeting =
      cached.series_meeting_ids.map((id) => transcriptById.get(id)).find((m): m is MeetingMemory => m !== undefined) ??
      cached.related_meeting_ids.map((id) => transcriptById.get(id)).find((m): m is MeetingMemory => m !== undefined) ??
      null;

    // Telegram alerts are forward-looking: only cite currently open commitments/waiting items (or "last_meeting").
    const prepBullets =
      mode === "ai" ? filterPrepBullets(cached.prep_bullets, openTaskIds, waitingIds).slice(0, 3) : [];

    return {
      mode,
      prep_bullets: prepBullets,
      open_tasks: openTasks.slice(0, 3),
      waiting_on_others: waitingOut.slice(0, 2),
      latest_meeting: latestMeeting,
    };
  }

  // ---- Branch 2: Cache Miss (Edges 1-4 in-memory over the single batch) ----
  const projectConcept: Concept | null = matchedProject
    ? (queryConcepts(matchedProject.shorthand || matchedProject.name, settings)[0] ?? null)
    : null;

  const seriesMeetings: MeetingMemory[] = [];
  const seriesMeetingIdSet = new Set<string>();
  for (const r of seriesTranscriptRows) {
    const id = str(r.file_id);
    const m = transcriptById.get(id);
    if (m && !seriesMeetingIdSet.has(id)) {
      seriesMeetingIdSet.add(id);
      seriesMeetings.push(m);
    }
  }
  if (!seriesMeetings.length && seriesKey) {
    // Fallback for unlinked / pre-0019 recurring series: attached_doc_ids or exact normalized series title.
    const normEventTitle = normalizeMeetingTitle(eventTitle);
    const attached = new Set(parseStringArray(payload.attached_doc_ids));
    for (const r of recentTranscriptRows) {
      const id = str(r.file_id);
      const rawTitle = str(r.title);
      const m = transcriptById.get(id);
      if (!m || seriesMeetingIdSet.has(id)) continue;
      if (attached.has(id) || (normEventTitle && normalizeMeetingTitle(rawTitle) === normEventTitle)) {
        seriesMeetingIdSet.add(id);
        seriesMeetings.push(m);
        if (seriesMeetings.length >= 5) break;
      }
    }
  }
  seriesMeetings.sort((a, b) => b.date.localeCompare(a.date));

  const seriesSourceSet = new Set(seriesMeetings.map((m) => `transcript:${m.file_id}`));
  const latestSeriesSource = seriesMeetings[0] ? `transcript:${seriesMeetings[0].file_id}` : "";

  const hardTasks: { id: string; title: string; reason: string; edgeRank: number }[] = [];
  for (const row of openTaskRows) {
    const id = str(row.id);
    const title = str(row.title);
    if (hasSeriesProvenance(row, seriesKey, seriesSourceSet)) {
      const meta = seriesEvidenceMeta(row, seriesKey, seriesSourceSet, latestSeriesSource);
      hardTasks.push({ id, title, reason: meta.reason, edgeRank: 0 });
      continue;
    }
    const matchedRef = hasDescRefs ? matchTaskToDescriptionRefs(row, descRefs, jiraSites) : null;
    if (matchedRef) {
      hardTasks.push({ id, title, reason: `Mentioned in description (${matchedRef})`, edgeRank: 1 });
      continue;
    }
    const waitHit = matchAttendeeField(str(row.waiting_on_me), attendees, self);
    const reqHit = waitHit ? null : matchAttendeeField(str(row.requester), attendees, self);
    const attHit = waitHit ?? reqHit;
    if (attHit && (!attendees.isLargeCall || taskMatchesProject(str(row.project), matchedProject))) {
      hardTasks.push({
        id,
        title,
        reason: waitHit ? `${waitHit} is waiting on you` : `Requested by ${attHit}`,
        edgeRank: 2,
      });
    }
  }
  hardTasks.sort((a, b) => a.edgeRank - b.edgeRank);
  let openTasks = hardTasks.slice(0, 3).map(({ id, title, reason }) => ({ id, title, reason }));

  const waitingOut: { id: string; title: string; who: string; reason: string }[] = [];
  for (const row of waitingRows) {
    if (waitingOut.length >= 2) break;
    const id = str(row.id);
    const isSeries = hasSeriesProvenance(row, seriesKey, seriesSourceSet);
    if (isSeries) {
      waitingOut.push({ id, title: str(row.title), who: str(row.who), reason: "From this series" });
      continue;
    }
    const attHit = matchAttendeeField(str(row.who), attendees, self);
    const largeOk =
      !attendees.isLargeCall ||
      (projectConcept !== null && conceptMatches(tokenize(str(row.title)), projectConcept)) ||
      (hasDescRefs && hasRefOverlap(extractRefs(str(row.title)), descRefs));
    if (attHit && largeOk) {
      waitingOut.push({ id, title: str(row.title), who: str(row.who), reason: `Waiting on ${attHit}` });
    }
  }

  let latestMeeting: MeetingMemory | null = seriesMeetings[0] ?? null;

  // Edge 4: Strict ad-hoc fallback ONLY when Edges 1-3 found 0 tasks, 0 waiting, 0 series meetings AND >= 2 topic terms.
  if (openTasks.length === 0 && waitingOut.length === 0 && seriesMeetings.length === 0 && topicConcepts.length >= 2) {
    const adHocMeetings: { m: MeetingMemory; titleHits: number; projectHit: number }[] = [];
    for (const r of recentTranscriptRows) {
      const m = transcriptById.get(str(r.file_id));
      if (!m) continue;
      const titleTokens = tokenize(m.title);
      const titleHits = matchConcepts(titleTokens, topicConcepts);
      if (titleHits < 2) continue;
      const projectHit = projectConcept && conceptMatches(titleTokens, projectConcept) ? 1 : 0;
      adHocMeetings.push({ m, titleHits, projectHit });
    }
    adHocMeetings.sort(
      (a, b) => b.titleHits - a.titleHits || b.projectHit - a.projectHit || b.m.date.localeCompare(a.m.date),
    );
    latestMeeting = dedupeMeetings(adHocMeetings.map((x) => x.m)).slice(0, 2)[0] ?? null;

    const adHocTasks: { id: string; title: string; titleHits: number; totalHits: number }[] = [];
    for (const row of openTaskRows) {
      const title = str(row.title);
      const hay = `${title} ${str(row.notes)} ${str(row.requester)} ${str(row.waiting_on_me)}`;
      const totalHits = matchConcepts(tokenize(hay), topicConcepts);
      if (totalHits < 2) continue;
      adHocTasks.push({
        id: str(row.id),
        title,
        titleHits: matchConcepts(tokenize(title), topicConcepts),
        totalHits,
      });
    }
    adHocTasks.sort((a, b) => b.titleHits - a.titleHits || b.totalHits - a.totalHits);
    openTasks = adHocTasks.slice(0, 3).map(({ id, title }) => ({ id, title, reason: "Matches meeting topic" }));
  }

  return {
    mode: "live",
    prep_bullets: [],
    open_tasks: openTasks,
    waiting_on_others: waitingOut,
    latest_meeting: latestMeeting,
  };
}
