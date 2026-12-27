// Cross-source Context & Memory queries (meetings, decisions, promises/commitments, waiting items, tasks).

import type { ContextBundle, MeetingMemory, MeetingNoteTab, NoteView, TaskView } from "../../shared/types.ts";
import { noteTab } from "./agenda_notes.ts";
import { type Db, type Row, str } from "./db.ts";
import { listPersonalNotes } from "./personal_notes.ts";
import type { Settings } from "./settings.ts";
import { brief, search } from "./tasks.ts";

export type Concept = readonly string[];

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "for",
  "to",
  "in",
  "on",
  "at",
  "by",
  "with",
  "from",
  "into",
  "about",
  "that",
  "this",
  "your",
  "our",
  "re",
  "fw",
  "ext",
  "vs",
  "project",
]);

export const MEETING_TYPE_WORDS = new Set([
  "meeting",
  "sync",
  "call",
  "standup",
  "touchpoint",
  "weekly",
  "daily",
  "monthly",
  "biweekly",
  "checkin",
  "catchup",
  "session",
  "update",
  "updates",
  "written",
  "notes",
  "status",
  "reminder",
]);

function stripQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).replace(/''/g, "'").replace(/\\"/g, '"').trim();
  }
  return t;
}

// Only a calendar day is an occurrence, never a document edit timestamp.
function occurrenceDay(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) return "";
  const day = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value ? value : "";
}

function sourceTitleDay(title: string): string {
  // The Drive meeting title convention used by transcript extraction. Don't guess
  // from ambiguous ranges, text in a summary, or the model's rewritten title.
  const stamps = title.match(/\b\d{4}\/\d{2}\/\d{2}\b/g);
  return stamps?.length === 1 ? occurrenceDay((stamps[0] ?? "").replaceAll("/", "-")) : "";
}

export type ParsedMeetingMemory = Omit<MeetingMemory, "waiting_on_others"> & {
  waiting_on_others: { owner: string; item: string; due: string; quote?: string }[];
};

/** Lightweight parser for the predictable extracted_yaml (or compact JSON) stored on transcripts. */
export function parseMeetingYaml(
  fileId: string,
  fallbackTitle: string,
  _modifiedTime: string,
  yaml: string,
): ParsedMeetingMemory {
  const out: ParsedMeetingMemory = {
    file_id: fileId,
    title: fallbackTitle,
    date: sourceTitleDay(fallbackTitle),
    summary: "",
    decisions: [],
    my_action_items: [],
    waiting_on_others: [],
    open_questions: [],
    link: `https://docs.google.com/document/d/${fileId}`,
  };
  const trimmed = yaml.trim();
  if (!trimmed) return out;

  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.meeting_title === "string" && obj.meeting_title.trim()) out.title = obj.meeting_title.trim();
        if (typeof obj.meeting_date === "string") {
          const day = obj.meeting_date.trim();
          if (day && !/^(?:null|~)$/i.test(day)) out.date = occurrenceDay(day);
        }
        if (typeof obj.summary === "string") out.summary = obj.summary.trim();
        if (Array.isArray(obj.decisions)) {
          for (const d of obj.decisions) {
            if (typeof d === "string" && d.trim()) out.decisions.push(d.trim());
          }
        }
        if (Array.isArray(obj.open_questions)) {
          for (const q of obj.open_questions) {
            if (typeof q === "string" && q.trim()) out.open_questions.push(q.trim());
          }
        }
        if (Array.isArray(obj.my_action_items)) {
          for (const entry of obj.my_action_items) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
            const rec = entry as Record<string, unknown>;
            const task = typeof rec.task === "string" ? rec.task.trim() : "";
            if (!task) continue;
            const requester = typeof rec.requester === "string" ? rec.requester.trim() : "";
            const rawDue = typeof rec.due === "string" ? rec.due.trim() : "";
            const due = rawDue && !/^(?:null|~)$/i.test(rawDue) ? rawDue : "";
            const quote = typeof rec.quote === "string" ? rec.quote.trim() : "";
            out.my_action_items.push({ task, requester, due, quote });
          }
        }
        if (Array.isArray(obj.waiting_on_others)) {
          for (const entry of obj.waiting_on_others) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
            const rec = entry as Record<string, unknown>;
            const owner = typeof rec.owner === "string" ? rec.owner.trim() : "";
            const item = typeof rec.item === "string" ? rec.item.trim() : "";
            if (!item && !owner) continue;
            const rawDue = typeof rec.due === "string" ? rec.due.trim() : "";
            const due = rawDue && !/^(?:null|~)$/i.test(rawDue) ? rawDue : "";
            const quote = typeof rec.quote === "string" ? rec.quote.trim() : "";
            out.waiting_on_others.push(quote ? { owner, item, due, quote } : { owner, item, due });
          }
        }
        return out;
      }
    } catch {
      // Not valid JSON; fall through to the line-based YAML parser.
    }
  }

  const lines = yaml
    .replace(/^```(?:ya?ml)?\s*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .split(/\r?\n/);
  let section = "";
  let curAction: { task: string; requester: string; due: string; quote: string } | null = null;
  let curWait: { owner: string; item: string; due: string; quote?: string } | null = null;

  const flush = () => {
    if (curAction?.task) out.my_action_items.push(curAction);
    curAction = null;
    if (curWait && (curWait.item || curWait.owner)) out.waiting_on_others.push(curWait);
    curWait = null;
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim() || line.trim().startsWith("#")) continue;

    // Top-level key
    const top = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (top) {
      flush();
      const key = top[1] ?? "";
      const val = stripQuotes(top[2] ?? "");
      section = key;
      if (key === "meeting_title" && val) out.title = val;
      else if (key === "meeting_date") {
        const day = stripQuotes((top[2] ?? "").replace(/(?:^|\s+)#.*$/, ""));
        if (day && !/^(?:null|~)$/i.test(day)) out.date = occurrenceDay(day);
      } else if (key === "summary" && val && val !== "|" && val !== ">") out.summary = val;
      continue;
    }

    // Continuation of multi-line summary
    if (section === "summary" && /^\s+/.test(line)) {
      out.summary = out.summary ? `${out.summary} ${line.trim()}` : line.trim();
      continue;
    }

    // Simple string list items (decisions, open_questions)
    const bullet = /^\s*-\s+(.*)$/.exec(line);
    if (section === "decisions" && bullet) {
      const text = stripQuotes(bullet[1] ?? "");
      if (text) out.decisions.push(text);
      continue;
    }
    if (section === "open_questions" && bullet) {
      const text = stripQuotes(bullet[1] ?? "");
      if (text) out.open_questions.push(text);
      continue;
    }

    // Structured list items (my_action_items, waiting_on_others)
    if (section === "my_action_items") {
      if (bullet) {
        const kv = /^([a-z_]+):\s*(.*)$/.exec(bullet[1] ?? "");
        if (kv) {
          if (curAction && (kv[1] === "task" || curAction.task)) {
            if (curAction.task) out.my_action_items.push(curAction);
            curAction = { task: "", requester: "", due: "", quote: "" };
          } else if (!curAction) {
            curAction = { task: "", requester: "", due: "", quote: "" };
          }
          const k = kv[1] ?? "";
          const v = stripQuotes(kv[2] ?? "");
          if (k === "task") curAction.task = v;
          else if (k === "requester") curAction.requester = v;
          else if (k === "due" && v && !/^(?:null|~)$/i.test(v)) curAction.due = v;
          else if (k === "quote") curAction.quote = v;
        }
        continue;
      }
      const sub = /^\s+([a-z_]+):\s*(.*)$/.exec(line);
      if (sub && curAction) {
        const k = sub[1] ?? "";
        const v = stripQuotes(sub[2] ?? "");
        if (k === "task") curAction.task = v;
        else if (k === "requester") curAction.requester = v;
        else if (k === "due" && v && !/^(?:null|~)$/i.test(v)) curAction.due = v;
        else if (k === "quote") curAction.quote = v;
      }
      continue;
    }

    if (section === "waiting_on_others") {
      if (bullet) {
        if (curWait && (curWait.item || curWait.owner)) out.waiting_on_others.push(curWait);
        curWait = { owner: "", item: "", due: "" };
        const kv = /^([a-z_]+):\s*(.*)$/.exec(bullet[1] ?? "");
        if (kv) {
          const k = kv[1] ?? "";
          const v = stripQuotes(kv[2] ?? "");
          if (k === "owner") curWait.owner = v;
          else if (k === "item") curWait.item = v;
          else if (k === "due" && v && !/^(?:null|~)$/i.test(v)) curWait.due = v;
          else if (k === "quote" && v) curWait.quote = v;
        }
        continue;
      }
      const sub = /^\s+([a-z_]+):\s*(.*)$/.exec(line);
      if (sub && curWait) {
        const k = sub[1] ?? "";
        const v = stripQuotes(sub[2] ?? "");
        if (k === "owner") curWait.owner = v;
        else if (k === "item") curWait.item = v;
        else if (k === "due" && v && !/^(?:null|~)$/i.test(v)) curWait.due = v;
        else if (k === "quote" && v) curWait.quote = v;
      }
    }
  }
  flush();
  return out;
}

/** Word-boundary Unicode tokenizer; expands S&T shorthand to show + tell and keeps hyphenated IDs intact. */
export function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  const low = text.toLowerCase();
  if (/\bs\s*&\s*t\b/i.test(low)) {
    out.add("show");
    out.add("tell");
  }
  for (const m of low.matchAll(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu)) {
    const whole = m[0];
    if (whole.length >= 2) out.add(whole);
    if (whole.includes("-")) {
      for (const part of whole.split("-")) {
        if (part.length >= 2) out.add(part);
      }
    }
  }
  return out;
}

export function projectAliasMap(settings?: Settings): Map<string, readonly string[]> {
  const map = new Map<string, readonly string[]>();
  for (const p of settings?.projects ?? []) {
    const aliases = new Set<string>();
    const short = p.shorthand.trim().toLowerCase();
    if (short.length >= 2) aliases.add(short);
    const nameTokens = [...tokenize(p.name)].filter((t) => !STOP_WORDS.has(t));
    if (nameTokens.length === 1 && nameTokens[0]) aliases.add(nameTokens[0]);
    if (aliases.size >= 2) {
      const group = [...aliases];
      for (const a of group) map.set(a, group);
    }
  }
  return map;
}

export function queryConcepts(q: string, settings?: Settings): Concept[] {
  const raw = [...tokenize(q)];
  if (!raw.length) return [];
  const filtered = raw.filter((w) => !STOP_WORDS.has(w));
  const terms = filtered.length ? filtered : raw;
  const aliases = projectAliasMap(settings);
  const seen = new Set<string>();
  const concepts: Concept[] = [];
  for (const term of terms) {
    const group = aliases.get(term) ?? [term];
    const key = group.join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    concepts.push(group);
  }
  return concepts;
}

function tokenMatchesSynonym(tokens: Set<string>, syn: string): boolean {
  if (tokens.has(syn)) return true;
  if (syn.length < 4 || syn.includes("-")) return false;
  for (const tok of tokens) {
    if (tok.startsWith(syn)) return true;
  }
  return false;
}

export function conceptMatches(tokens: Set<string>, concept: Concept): boolean {
  for (const syn of concept) {
    if (tokenMatchesSynonym(tokens, syn)) return true;
  }
  return false;
}

export function matchConcepts(tokens: Set<string>, concepts: readonly Concept[]): number {
  if (!concepts.length) return 1;
  let hits = 0;
  for (const c of concepts) if (conceptMatches(tokens, c)) hits++;
  return hits;
}

export function isRsvpTask(task: Pick<TaskView, "kind" | "source_id">): boolean {
  return task.kind === "rsvp" || (task.source_id ?? "").startsWith("rsvp:");
}

export function meetingHaystack(m: MeetingMemory): string {
  return [
    m.title,
    m.date,
    m.summary,
    ...m.decisions,
    ...m.my_action_items.map((a) => `${a.task} ${a.requester} ${a.quote}`),
    ...m.waiting_on_others.map((w) => `${w.owner} ${w.item}`),
    ...m.open_questions,
  ].join(" ");
}

/** Batch-load cleaned Quick/Full note tabs for a small set of winning meeting memories. */
export async function attachNoteTabs(ws: Db, meetings: MeetingMemory[]): Promise<void> {
  if (!meetings.length) return;
  const ids = [...new Set(meetings.map((m) => m.file_id))];
  const placeholders = ids.map(() => "?").join(",");
  const rows = await ws.all(
    `SELECT file_id, title, substr(raw_markdown, 1, 32000) AS tabs
     FROM transcripts WHERE file_id IN (${placeholders})`,
    ids,
  );
  const byId = new Map<string, MeetingNoteTab | null>();
  for (const row of rows) {
    const id = str(row.file_id);
    byId.set(id, noteTab(str(row.tabs), str(row.title)));
  }
  for (const m of meetings) {
    if (byId.has(m.file_id)) m.note_tab = byId.get(m.file_id) ?? null;
  }
}

export async function searchMeetings(
  ws: Db,
  opts?: { q?: string; since?: string; limit?: number; settings?: Settings; includeNotes?: boolean },
): Promise<MeetingMemory[]> {
  const limit = Math.trunc(Math.min(Math.max(opts?.limit ?? 15, 1), 50));
  const since = (opts?.since ?? "").trim();
  const concepts = queryConcepts(opts?.q ?? "", opts?.settings);
  const eligible = `SELECT file_id, title, extracted_yaml
     FROM transcripts
     WHERE status != 'auto_skipped' AND COALESCE(extracted_yaml, '') != ''`;

  // Even blank queries need the parsed occurrence date. Scan by stable file ID,
  // keeping only the best results across pages. Stable sort preserves ID order on ties.
  const pageSize = 120;
  const minHits = Math.ceil(concepts.length / 2);
  const best: { m: MeetingMemory; titleHits: number; totalHits: number }[] = [];
  let after: string | undefined;
  for (;;) {
    const rows: Row[] = await ws.all(
      `${eligible} AND file_id ${after === undefined ? "IS NOT NULL" : "> ?"} ORDER BY file_id LIMIT ?`,
      after === undefined ? [pageSize] : [after, pageSize],
    );
    for (const row of rows) {
      const m = parseMeetingYaml(str(row.file_id), str(row.title), "", str(row.extracted_yaml));
      if (since && (!m.date || m.date < since)) continue;
      if (!concepts.length) {
        best.push({ m, titleHits: 0, totalHits: 0 });
        continue;
      }
      const hayTokens = tokenize(meetingHaystack(m));
      const totalHits = matchConcepts(hayTokens, concepts);
      if (totalHits >= minHits) {
        best.push({ m, titleHits: matchConcepts(tokenize(m.title), concepts), totalHits });
      }
    }
    best.sort((a, b) => b.titleHits - a.titleHits || b.totalHits - a.totalHits || b.m.date.localeCompare(a.m.date));
    if (best.length > limit) best.length = limit;
    if (rows.length < pageSize) break;
    after = str(rows.at(-1)?.file_id);
  }
  const results = best.map((x) => x.m);
  if (opts?.includeNotes) await attachNoteTabs(ws, results);
  return results;
}

/**
 * Cross-source memory lookup for any person, project, meeting, or topic:
 * open tasks & commitments, recently closed tasks, waiting-on-others, meeting summaries/decisions/promises,
 * FYI notes, personal notes, and upcoming meetings.
 */
export async function getContext(
  ws: Db,
  settings: Settings,
  opts: { query: string; includeClosed?: boolean; includeNotes?: boolean },
): Promise<ContextBundle> {
  const query = opts.query.trim();
  const concepts = queryConcepts(query, settings);
  const includeClosed = opts.includeClosed !== false;
  const wantsRsvp = tokenize(query).has("rsvp");
  const now = Date.now();

  const [b, meetings, personalNotes, closedSearch] = await Promise.all([
    brief(ws, settings),
    searchMeetings(ws, { q: query, limit: 8, settings, includeNotes: opts.includeNotes === true }),
    listPersonalNotes(ws, { q: query, limit: 10 }),
    includeClosed
      ? search(ws, settings, {
          q: query,
          status: "closed",
          closedBetween: [new Date(now - 30 * 86_400_000).toISOString(), new Date(now).toISOString()],
          limit: 10,
        })
      : Promise.resolve({ tasks: [] }),
  ]);

  const allOpen = Object.values(b.tiers)
    .flat()
    .filter((t) => wantsRsvp || !isRsvpTask(t));
  const minHits = concepts.length <= 1 ? 1 : Math.ceil(concepts.length * 0.5);

  const open_tasks = concepts.length
    ? allOpen.filter((t) => {
        const hay = `${t.id} ${t.title} ${t.project} ${t.requester} ${t.waiting_on_me} ${t.notes} ${t.source_id ?? ""}`;
        return matchConcepts(tokenize(hay), concepts) >= minHits;
      })
    : allOpen.slice(0, 15);

  const waiting_on_others = concepts.length
    ? b.waiting_on_others.filter((w) => matchConcepts(tokenize(`${w.title} ${w.who}`), concepts) >= minHits)
    : b.waiting_on_others;

  const allNotes: NoteView[] = [...b.notes.info, ...b.notes.announcement, ...b.notes.learning];
  const notes = concepts.length
    ? allNotes.filter((n) => matchConcepts(tokenize(n.title), concepts) >= minHits)
    : allNotes.slice(0, 10);

  const upcoming_meetings = concepts.length
    ? b.upcoming_meetings.filter(
        (m) => matchConcepts(tokenize(`${m.title} ${m.organizer} ${m.location}`), concepts) >= minHits,
      )
    : b.upcoming_meetings.slice(0, 8);

  const dedupedMeetings: MeetingMemory[] = [];
  const seenStamped = new Set<string>();
  for (const m of meetings) {
    const stamped = /\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}/.test(m.title) ? m.title.trim().toLowerCase() : "";
    if (stamped) {
      if (seenStamped.has(stamped)) continue;
      seenStamped.add(stamped);
    }
    dedupedMeetings.push(m);
  }

  return {
    query,
    open_tasks: open_tasks.slice(0, 25),
    recently_closed_tasks: closedSearch.tasks.filter((t) => wantsRsvp || !isRsvpTask(t)).slice(0, 10),
    waiting_on_others: waiting_on_others.slice(0, 15),
    meetings: dedupedMeetings,
    notes: notes.slice(0, 15),
    personal_notes: personalNotes,
    upcoming_meetings: upcoming_meetings.slice(0, 8),
  };
}

/**
 * Single-subrequest context lookup for Telegram meeting alerts.
 * Batches open tasks, waiting-on-others notes, and recent transcripts into ONE ws.many call.
 */
export async function getMeetingAlertContext(
  ws: Db,
  query: string,
  settings?: Settings,
): Promise<{
  open_tasks: { id: string; title: string }[];
  waiting_on_others: { title: string; who: string }[];
  latest_meeting: MeetingMemory | null;
}> {
  const concepts = queryConcepts(query, settings);
  if (!concepts.length) return { open_tasks: [], waiting_on_others: [], latest_meeting: null };

  const [taskRows = [], waitingRows = [], transcriptRows = []] = await ws.many([
    {
      sql: `SELECT id, title, project, kind, requester, waiting_on_me, notes, source_id
            FROM tasks WHERE status NOT IN ('completed', 'cancelled')
              AND COALESCE(kind, '') <> 'rsvp' AND COALESCE(source_id, '') NOT LIKE 'rsvp:%'
            ORDER BY updated_at DESC LIMIT 200`,
    },
    {
      sql: `SELECT title, who FROM notes WHERE type = 'waiting' AND closed_at IS NULL
            ORDER BY first_seen DESC LIMIT 100`,
    },
    {
      sql: `SELECT file_id, title, modified_time, extracted_yaml
            FROM transcripts
            WHERE status != 'auto_skipped' AND COALESCE(extracted_yaml, '') != ''
            ORDER BY modified_time DESC LIMIT 80`,
    },
  ]);

  const minHits = concepts.length <= 1 ? 1 : Math.ceil(concepts.length * 0.5);
  const open_tasks = taskRows
    .map((r) => {
      const id = str(r.id);
      const title = str(r.title);
      const hay = `${id} ${title} ${str(r.project)} ${str(r.requester)} ${str(r.waiting_on_me)} ${str(r.notes)} ${str(r.source_id)}`;
      return {
        id,
        title,
        totalHits: matchConcepts(tokenize(hay), concepts),
        titleHits: matchConcepts(tokenize(title), concepts),
      };
    })
    .filter((t) => t.totalHits >= minHits)
    .sort((a, b) => b.titleHits - a.titleHits || b.totalHits - a.totalHits)
    .slice(0, 4)
    .map(({ id, title }) => ({ id, title }));

  const waiting_on_others = waitingRows
    .map((r) => ({ title: str(r.title), who: str(r.who) }))
    .filter((w) => matchConcepts(tokenize(`${w.title} ${w.who}`), concepts) >= minHits)
    .slice(0, 3);

  const meetings = transcriptRows
    .map((r) => parseMeetingYaml(str(r.file_id), str(r.title), str(r.modified_time), str(r.extracted_yaml)))
    .map((m) => ({
      m,
      titleHits: matchConcepts(tokenize(m.title), concepts),
      totalHits: matchConcepts(tokenize(meetingHaystack(m)), concepts),
    }))
    .filter((x) => x.totalHits >= minHits)
    .sort((a, b) => b.titleHits - a.titleHits || b.totalHits - a.totalHits || b.m.date.localeCompare(a.m.date));

  return { open_tasks, waiting_on_others, latest_meeting: meetings[0]?.m ?? null };
}
