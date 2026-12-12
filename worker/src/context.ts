// Cross-source Context & Memory queries (meetings, decisions, promises/commitments, waiting items, tasks).

import type { ContextBundle, MeetingMemory, NoteView } from "../../shared/types.ts";
import { type Db, type Row, str } from "./db.ts";
import { listPersonalNotes } from "./personal_notes.ts";
import type { Settings } from "./settings.ts";
import { brief, search } from "./tasks.ts";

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

/** Lightweight parser for the predictable extracted_yaml stored on transcripts. */
export function parseMeetingYaml(
  fileId: string,
  fallbackTitle: string,
  _modifiedTime: string,
  yaml: string,
): MeetingMemory {
  const out: MeetingMemory = {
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
  if (!yaml.trim()) return out;

  const lines = yaml
    .replace(/^```(?:ya?ml)?\s*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .split(/\r?\n/);
  let section = "";
  let curAction: { task: string; requester: string; due: string; quote: string } | null = null;
  let curWait: { owner: string; item: string; due: string } | null = null;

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
          else if (k === "due" && v !== "null") curAction.due = v;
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
        else if (k === "due" && v !== "null") curAction.due = v;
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
          else if (k === "due" && v !== "null") curWait.due = v;
        }
        continue;
      }
      const sub = /^\s+([a-z_]+):\s*(.*)$/.exec(line);
      if (sub && curWait) {
        const k = sub[1] ?? "";
        const v = stripQuotes(sub[2] ?? "");
        if (k === "owner") curWait.owner = v;
        else if (k === "item") curWait.item = v;
        else if (k === "due" && v !== "null") curWait.due = v;
      }
    }
  }
  flush();
  return out;
}

function queryTerms(q: string): string[] {
  return q
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function matchScore(haystack: string, terms: string[]): number {
  if (!terms.length) return 1;
  const low = haystack.toLowerCase();
  let hits = 0;
  for (const w of terms) if (low.includes(w)) hits++;
  return hits;
}

export async function searchMeetings(
  ws: Db,
  opts?: { q?: string; since?: string; limit?: number },
): Promise<MeetingMemory[]> {
  const limit = Math.trunc(Math.min(Math.max(opts?.limit ?? 15, 1), 50));
  const since = (opts?.since ?? "").trim();
  const terms = queryTerms(opts?.q ?? "");
  const eligible = `SELECT file_id, title, extracted_yaml
     FROM transcripts
     WHERE status != 'auto_skipped' AND COALESCE(extracted_yaml, '') != ''`;

  // Even blank queries need the parsed occurrence date. Scan by stable file ID,
  // keeping only the best results across pages. Stable sort preserves ID order on ties.
  const pageSize = 120;
  const minHits = Math.ceil(terms.length / 2);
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
      if (!terms.length) {
        best.push({ m, titleHits: 0, totalHits: 0 });
        continue;
      }
      const hay = [
        m.title,
        m.date,
        m.summary,
        ...m.decisions,
        ...m.my_action_items.map((a) => `${a.task} ${a.requester} ${a.quote}`),
        ...m.waiting_on_others.map((w) => `${w.owner} ${w.item}`),
        ...m.open_questions,
      ].join(" ");
      const totalHits = matchScore(hay, terms);
      if (totalHits >= minHits) {
        best.push({ m, titleHits: matchScore(m.title, terms), totalHits });
      }
    }
    best.sort((a, b) => b.totalHits - a.totalHits || b.titleHits - a.titleHits || b.m.date.localeCompare(a.m.date));
    if (best.length > limit) best.length = limit;
    if (rows.length < pageSize) break;
    after = str(rows.at(-1)?.file_id);
  }
  return best.map((x) => x.m);
}

/**
 * Cross-source memory lookup for any person, project, meeting, or topic:
 * open tasks & commitments, recently closed tasks, waiting-on-others, meeting summaries/decisions/promises,
 * FYI notes, personal notes, and upcoming meetings.
 */
export async function getContext(
  ws: Db,
  settings: Settings,
  opts: { query: string; includeClosed?: boolean },
): Promise<ContextBundle> {
  const query = opts.query.trim();
  const terms = queryTerms(query);
  const includeClosed = opts.includeClosed !== false;
  const now = Date.now();

  const [b, meetings, personalNotes, closedSearch] = await Promise.all([
    brief(ws, settings),
    searchMeetings(ws, { q: query, limit: 8 }),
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

  const allOpen = Object.values(b.tiers).flat();
  const minHits = terms.length <= 1 ? 1 : Math.ceil(terms.length * 0.5);

  const open_tasks = terms.length
    ? allOpen.filter((t) => {
        const hay = `${t.id} ${t.title} ${t.project} ${t.requester} ${t.waiting_on_me} ${t.notes} ${t.source_id ?? ""}`;
        return matchScore(hay, terms) >= minHits;
      })
    : allOpen.slice(0, 15);

  const waiting_on_others = terms.length
    ? b.waiting_on_others.filter((w) => matchScore(`${w.title} ${w.who}`, terms) >= minHits)
    : b.waiting_on_others;

  const allNotes: NoteView[] = [...b.notes.info, ...b.notes.announcement, ...b.notes.learning];
  const notes = terms.length ? allNotes.filter((n) => matchScore(n.title, terms) >= minHits) : allNotes.slice(0, 10);

  const upcoming_meetings = terms.length
    ? b.upcoming_meetings.filter((m) => matchScore(`${m.title} ${m.organizer} ${m.location}`, terms) >= minHits)
    : b.upcoming_meetings.slice(0, 8);

  return {
    query,
    open_tasks: open_tasks.slice(0, 25),
    recently_closed_tasks: closedSearch.tasks.slice(0, 10),
    waiting_on_others: waiting_on_others.slice(0, 15),
    meetings,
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
): Promise<{
  open_tasks: { id: string; title: string }[];
  waiting_on_others: { title: string; who: string }[];
  latest_meeting: MeetingMemory | null;
}> {
  const terms = queryTerms(query);
  if (!terms.length) return { open_tasks: [], waiting_on_others: [], latest_meeting: null };

  const [taskRows = [], waitingRows = [], transcriptRows = []] = await ws.many([
    {
      sql: `SELECT id, title, project, requester, waiting_on_me, notes, source_id
            FROM tasks WHERE status NOT IN ('completed', 'cancelled')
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

  const minHits = terms.length <= 1 ? 1 : Math.ceil(terms.length * 0.5);
  const open_tasks = taskRows
    .map((r) => {
      const id = str(r.id);
      const title = str(r.title);
      const hay = `${id} ${title} ${str(r.project)} ${str(r.requester)} ${str(r.waiting_on_me)} ${str(r.notes)} ${str(r.source_id)}`;
      return { id, title, totalHits: matchScore(hay, terms), titleHits: matchScore(title, terms) };
    })
    .filter((t) => t.totalHits >= minHits)
    .sort((a, b) => b.totalHits - a.totalHits || b.titleHits - a.titleHits)
    .slice(0, 4)
    .map(({ id, title }) => ({ id, title }));

  const waiting_on_others = waitingRows
    .map((r) => ({ title: str(r.title), who: str(r.who) }))
    .filter((w) => matchScore(`${w.title} ${w.who}`, terms) >= minHits)
    .slice(0, 3);

  const meetings = transcriptRows
    .map((r) => parseMeetingYaml(str(r.file_id), str(r.title), str(r.modified_time), str(r.extracted_yaml)))
    .map((m) => {
      const hay = [
        m.title,
        m.date,
        m.summary,
        ...m.decisions,
        ...m.my_action_items.map((a) => `${a.task} ${a.requester} ${a.quote}`),
        ...m.waiting_on_others.map((w) => `${w.owner} ${w.item}`),
        ...m.open_questions,
      ].join(" ");
      return { m, titleHits: matchScore(m.title, terms), totalHits: matchScore(hay, terms) };
    })
    .filter((x) => (terms.length === 1 ? x.totalHits >= 1 : x.totalHits >= Math.ceil(terms.length * 0.5)))
    .sort((a, b) => b.totalHits - a.totalHits || b.titleHits - a.titleHits || b.m.date.localeCompare(a.m.date));

  return { open_tasks, waiting_on_others, latest_meeting: meetings[0]?.m ?? null };
}
