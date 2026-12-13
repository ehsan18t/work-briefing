// Event-aware Meeting Context: unifies calendar series, linked meeting notes, provenance-linked tasks, and memory.

import type {
  MeetingContextBundle,
  MeetingMemory,
  NoteView,
  ProjectConfig,
  SeriesDoc,
  TaskView,
} from "../../shared/types.ts";
import { baseSeriesId, normalizeMeetingTitle } from "./agenda_notes.ts";
import {
  attachNoteTabs,
  type Concept,
  conceptMatches,
  isRsvpTask,
  MEETING_TYPE_WORDS,
  matchConcepts,
  meetingHaystack,
  parseMeetingYaml,
  queryConcepts,
  tokenize,
} from "./context.ts";
import { type Db, type Row, str } from "./db.ts";
import { CURRENT_CALENDAR } from "./google.ts";
import { HttpError } from "./http.ts";
import { listPersonalNotes } from "./personal_notes.ts";
import type { Settings } from "./settings.ts";
import { brief, search } from "./tasks.ts";

const DOC_ID = /^[\w-]+$/;
const ISO_DAY = /^\d{4}-\d\d-\d\d$/;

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

function asText(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
}

function parseSources(raw: unknown): string[] {
  return parseStringArray(raw);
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
  const withoutProjectAndType = all.filter((concept) => {
    if (concept.some((s) => projectTokens.has(s))) return false;
    if (concept.every((s) => MEETING_TYPE_WORDS.has(s))) return false;
    return true;
  });
  const self = userSelfTokens(settings);
  const withoutSelf = withoutProjectAndType.filter((concept) => !concept.every((s) => self.has(s)));
  return withoutSelf.length ? withoutSelf : withoutProjectAndType;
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

/**
 * Unified, event-aware Meeting Context for an Agenda calendar item.
 * Combines series history (across Calendar splits and pre-backfill rows), series docs,
 * related topic meetings, provenance-linked open tasks/waiting/notes, and cleaned note tabs.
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
    payload = JSON.parse(str(selectedRow.payload_json)) as Record<string, unknown>;
  } catch {
    throw new HttpError(404, "not_found", "Calendar event data is unreadable.");
  }

  const eventTitle = asText(payload.title);
  const eventStart = asText(payload.start);
  const eventEnd = asText(payload.end);
  const eventContainer = str(selectedRow.container);
  const eventThread = str(selectedRow.thread_id);
  const eventSeriesBase = eventThread ? baseSeriesId(eventThread) : "";
  const eventTs = str(selectedRow.item_timestamp);
  const eventMs = Date.parse(eventTs);
  const nowMs = Date.now();

  const matchedProject = findMatchingProject(eventTitle, settings);
  const projectConcept: Concept | null = matchedProject
    ? (queryConcepts(matchedProject.shorthand || matchedProject.name, settings)[0] ?? null)
    : null;
  const topicConcepts = extractTopicConcepts(eventTitle, settings, matchedProject);
  const personalQuery = topicConcepts.length
    ? topicConcepts.map((c) => c[0] ?? "").join(" ")
    : matchedProject?.name || eventTitle;

  // Fetch calendar index, brief, task/note provenance, and personal notes in parallel.
  const [calRows, b, taskSourceRows, noteSourceRows, personalNotes] = await Promise.all([
    ws.all(
      `SELECT source_key, container, thread_id, item_timestamp,
              json_extract(payload_json, '$.title') AS title,
              json_extract(payload_json, '$.start') AS start,
              json_extract(payload_json, '$.status') AS status,
              json_extract(payload_json, '$.my_rsvp') AS my_rsvp,
              json_extract(payload_json, '$.attached_doc_ids') AS doc_ids,
              json_extract(payload_json, '$.attached_docs') AS docs
       FROM raw_items
       WHERE source_type = 'calendar' AND ${CURRENT_CALENDAR} AND json_valid(payload_json)`,
    ),
    brief(ws, settings),
    ws.all(
      `SELECT id, sources_json FROM tasks
       WHERE status NOT IN ('completed', 'cancelled') AND COALESCE(sources_json, '') LIKE '%transcript:%'`,
    ),
    ws.all(
      `SELECT id, sources_json FROM notes WHERE closed_at IS NULL AND COALESCE(sources_json, '') LIKE '%transcript:%'`,
    ),
    personalQuery.trim() ? listPersonalNotes(ws, { q: personalQuery, limit: 5 }) : Promise.resolve([]),
  ]);

  const allCal = calRows.map(toCalEventRow);

  // Track global document ownership across all current-calendar events to prevent cross-series leakage.
  const docOwners = new Map<string, { events: Set<string>; series: Set<string> }>();
  const titleDaySeries = new Map<string, Set<string>>();
  for (const c of allCal) {
    const seriesTag = `${c.container}|${c.base_series || c.source_key}`;
    for (const id of c.attached_doc_ids) {
      if (!DOC_ID.test(id)) continue;
      let owner = docOwners.get(id);
      if (!owner) {
        owner = { events: new Set(), series: new Set() };
        docOwners.set(id, owner);
      }
      owner.events.add(c.source_key);
      owner.series.add(seriesTag);
    }
    if (c.status !== "cancelled" && c.my_rsvp !== "declined" && c.norm_title) {
      for (const d of new Set([c.day, c.utc_day])) {
        if (!ISO_DAY.test(d)) continue;
        const key = `${c.norm_title}|${d}`;
        let set = titleDaySeries.get(key);
        if (!set) {
          set = new Set();
          titleDaySeries.set(key, set);
        }
        set.add(seriesTag);
      }
    }
  }

  const selectedSeriesTag = `${eventContainer}|${eventSeriesBase || eventKey}`;
  const selectedActive = asText(payload.status) !== "cancelled" && asText(payload.my_rsvp) !== "declined";

  // Find past/current occurrences belonging to this exact event or recurring series on the same calendar.
  const seriesOccurrences: CalEventRow[] = [];
  if (selectedActive && eventContainer.trim()) {
    for (const c of allCal) {
      if (c.container !== eventContainer) continue;
      if (c.status === "cancelled" || c.my_rsvp === "declined") continue;
      const cMs = Date.parse(c.item_timestamp);
      if (!Number.isFinite(cMs) || cMs > nowMs) continue;
      const isSelf = c.source_key === eventKey;
      const isPriorSeries =
        Boolean(eventSeriesBase) && c.base_series === eventSeriesBase && Number.isFinite(eventMs) && cMs < eventMs;
      if (isSelf || isPriorSeries) seriesOccurrences.push(c);
    }
  }
  seriesOccurrences.sort((a, b) => Date.parse(b.item_timestamp) - Date.parse(a.item_timestamp));

  // Detect series-wide running docs attached exclusively to occurrences of this base series (not dated transcripts).
  const seriesDocIds = new Set<string>();
  const seriesDocFallbackTitle = new Map<string, string>();
  if (selectedActive && eventSeriesBase) {
    const nonGeminiName = (docs: string[]) =>
      docs.find((name) => name && !/^notes by gemini$/i.test(name.trim()) && !DOC_ID.test(name.trim())) ?? "";
    const selectedIds = parseStringArray(
      Array.isArray(payload.attached_doc_ids) ? JSON.stringify(payload.attached_doc_ids) : "",
    );
    const selectedDocNames = parseStringArray(
      Array.isArray(payload.attached_docs) ? JSON.stringify(payload.attached_docs) : "",
    );
    for (const id of selectedIds) {
      const owner = docOwners.get(id);
      if (owner && owner.events.size > 1 && owner.series.size === 1 && owner.series.has(selectedSeriesTag)) {
        seriesDocIds.add(id);
        const label = nonGeminiName(selectedDocNames);
        if (label && !seriesDocFallbackTitle.has(id)) seriesDocFallbackTitle.set(id, label);
      }
    }
    for (const c of seriesOccurrences) {
      for (const id of c.attached_doc_ids) {
        const owner = docOwners.get(id);
        if (owner && owner.events.size > 1 && owner.series.size === 1 && owner.series.has(selectedSeriesTag)) {
          seriesDocIds.add(id);
          const label = nonGeminiName(c.attached_docs);
          if (label && !seriesDocFallbackTitle.has(id)) seriesDocFallbackTitle.set(id, label);
        }
      }
    }
  }

  // Scan eligible transcripts once to resolve: (a) series_docs titles, (b) series_meetings, and (c) related meetings.
  const uniqueDocToOccurrence = new Map<string, CalEventRow>();
  const fallbackOccurrenceByKey = new Map<string, CalEventRow>();
  for (const occ of seriesOccurrences) {
    let hasUniqueId = false;
    for (const id of occ.attached_doc_ids) {
      const owner = docOwners.get(id);
      if (owner && owner.events.size === 1 && owner.events.has(occ.source_key)) {
        uniqueDocToOccurrence.set(id, occ);
        hasUniqueId = true;
      }
    }
    if (!hasUniqueId && occ.norm_title) {
      for (const d of new Set([occ.day, occ.utc_day])) {
        if (!ISO_DAY.test(d)) continue;
        const key = `${occ.norm_title}|${d}`;
        const competing = titleDaySeries.get(key);
        if (competing && competing.size === 1 && competing.has(selectedSeriesTag)) {
          fallbackOccurrenceByKey.set(key, occ);
        }
      }
    }
  }

  const seriesByOccurrence = new Map<string, { m: MeetingMemory; viaId: boolean; ts: number }>();
  const seriesDocTitles = new Map<string, string>();
  const relatedCandidates: {
    m: MeetingMemory;
    titleTopicHits: number;
    projectHit: number;
    totalTopicHits: number;
  }[] = [];

  const recentProjectCutoff = new Date(nowMs - 21 * 86_400_000).toISOString().slice(0, 10);
  const minTopicHits = topicConcepts.length <= 2 ? 1 : Math.ceil(topicConcepts.length * 0.5);

  const pageSize = 120;
  let after: string | undefined;
  for (;;) {
    const rows = await ws.all(
      `SELECT file_id, title, extracted_yaml
       FROM transcripts
       WHERE status != 'auto_skipped' AND file_id ${after === undefined ? "IS NOT NULL" : "> ?"}
       ORDER BY file_id LIMIT ?`,
      after === undefined ? [pageSize] : [after, pageSize],
    );
    for (const row of rows) {
      const fileId = str(row.file_id);
      const rawTitle = str(row.title);
      const yaml = str(row.extracted_yaml);

      if (seriesDocIds.has(fileId)) {
        // Skip accidentally template-attached single-day Gemini transcripts.
        if (titleDateStamps(rawTitle).length) seriesDocIds.delete(fileId);
        else seriesDocTitles.set(fileId, rawTitle);
        continue;
      }

      const parsed = parseMeetingYaml(fileId, rawTitle, "", yaml);

      // 1. Direct provider attachment match on a series occurrence.
      const directOcc = uniqueDocToOccurrence.get(fileId);
      if (directOcc && titleDateMatchesDay(rawTitle, directOcc.day, directOcc.utc_day)) {
        if (!parsed.date && ISO_DAY.test(directOcc.day)) parsed.date = directOcc.day;
        const prev = seriesByOccurrence.get(directOcc.source_key);
        if (!prev?.viaId || (yaml.length > 0 && !prev.m.summary)) {
          seriesByOccurrence.set(directOcc.source_key, {
            m: parsed,
            viaId: true,
            ts: Date.parse(directOcc.item_timestamp),
          });
        }
        continue;
      }

      // 2. Fallback for pre-backfill series occurrences: exact normalized meeting title + exact date.
      const normTranscript = normalizeMeetingTitle(rawTitle);
      const fallbackOcc =
        normTranscript && parsed.date ? fallbackOccurrenceByKey.get(`${normTranscript}|${parsed.date}`) : undefined;
      if (fallbackOcc && titleDateMatchesDay(rawTitle, fallbackOcc.day, fallbackOcc.utc_day)) {
        const prev = seriesByOccurrence.get(fallbackOcc.source_key);
        if (!prev) {
          seriesByOccurrence.set(fallbackOcc.source_key, {
            m: parsed,
            viaId: false,
            ts: Date.parse(fallbackOcc.item_timestamp),
          });
        }
        continue;
      }

      // 3. Related meetings (require extracted memory so raw unextracted docs aren't blindly surfaced).
      if (!yaml.trim()) continue;
      if (topicConcepts.length > 0) {
        const hayTokens = tokenize(meetingHaystack(parsed));
        const totalTopicHits = matchConcepts(hayTokens, topicConcepts);
        if (totalTopicHits >= minTopicHits) {
          const titleTokens = tokenize(parsed.title);
          const titleTopicHits = matchConcepts(titleTokens, topicConcepts);
          const projectHit = projectConcept
            ? conceptMatches(titleTokens, projectConcept)
              ? 2
              : conceptMatches(hayTokens, projectConcept)
                ? 1
                : 0
            : 0;
          relatedCandidates.push({ m: parsed, titleTopicHits, projectHit, totalTopicHits });
        }
      } else if (projectConcept) {
        // General project series (e.g. Project Mohona Standup): surface only recent project-titled meetings.
        if (
          parsed.date &&
          parsed.date >= recentProjectCutoff &&
          conceptMatches(tokenize(parsed.title), projectConcept)
        ) {
          relatedCandidates.push({ m: parsed, titleTopicHits: 0, projectHit: 2, totalTopicHits: 1 });
        }
      }
    }
    if (rows.length < pageSize) break;
    after = str(rows.at(-1)?.file_id);
  }

  const seriesDocs: SeriesDoc[] = [...seriesDocIds]
    .filter((id) => DOC_ID.test(id))
    .map((id) => ({
      file_id: id,
      title: seriesDocTitles.get(id) || seriesDocFallbackTitle.get(id) || "Shared series notes",
      link: `https://docs.google.com/document/d/${id}`,
    }));

  const rawSeriesMeetings = [...seriesByOccurrence.values()]
    .sort((a, b) => b.ts - a.ts || b.m.date.localeCompare(a.m.date))
    .map((x) => x.m)
    .slice(0, 8);

  const seriesIds = new Set(rawSeriesMeetings.map((m) => m.file_id));

  // Rank and filter related meetings.
  let filteredRelated = relatedCandidates.filter((c) => !seriesIds.has(c.m.file_id) && !seriesDocIds.has(c.m.file_id));
  if (topicConcepts.length >= 2) {
    const titleMatched = filteredRelated.filter((c) => c.titleTopicHits >= 1);
    // When actual topic-titled meetings exist (e.g. Dry Run / S&T reviews), don't drown them with routine standups.
    if (titleMatched.length >= 2) filteredRelated = titleMatched;
  }
  filteredRelated.sort(
    (a, b) =>
      b.titleTopicHits - a.titleTopicHits ||
      b.projectHit - a.projectHit ||
      b.m.date.localeCompare(a.m.date) ||
      b.totalTopicHits - a.totalTopicHits,
  );
  const relatedCap = topicConcepts.length > 0 ? 6 : 3;
  const relatedMeetings = dedupeMeetings(filteredRelated.map((x) => x.m)).slice(0, relatedCap);

  // Batch-load cleaned Quick/Full note tabs for winning series + related meetings only.
  await attachNoteTabs(ws, [...rawSeriesMeetings, ...relatedMeetings]);
  const seriesMeetings = dedupeMeetings(rawSeriesMeetings.filter(hasMemoryContent));

  // Build provenance sets (`transcript:<file_id>`) from linked series + related meetings.
  const seriesSourceSet = new Set(seriesMeetings.map((m) => `transcript:${m.file_id}`));
  const relatedSourceSet = new Set(relatedMeetings.map((m) => `transcript:${m.file_id}`));
  const allLinkedSources = new Set([...seriesSourceSet, ...relatedSourceSet]);

  const taskSources = new Map<string, string[]>();
  for (const r of taskSourceRows) taskSources.set(str(r.id), parseSources(r.sources_json));
  const noteSources = new Map<string, string[]>();
  for (const r of noteSourceRows) noteSources.set(str(r.id), parseSources(r.sources_json));

  // Score and select actionable open tasks (never calendar RSVP nudges).
  const allOpen = Object.values(b.tiers)
    .flat()
    .filter((t) => !isRsvpTask(t));
  const activeTiers = new Set(["now", "today", "week"]);
  const scoredTasks: { task: TaskView; score: number; index: number }[] = [];
  for (let i = 0; i < allOpen.length; i++) {
    const t = allOpen[i];
    if (!t) continue;
    const sources = taskSources.get(t.id) ?? [];
    const fromSeries = sources.some((s) => seriesSourceSet.has(s));
    const fromRelated = !fromSeries && sources.some((s) => relatedSourceSet.has(s));
    const projMatch = Boolean(
      matchedProject &&
        (t.project.toLowerCase() === matchedProject.shorthand.toLowerCase() ||
          t.project.toLowerCase() === matchedProject.name.toLowerCase()),
    );

    let score = 0;
    if (fromSeries) score += 300;
    else if (fromRelated) score += 220;

    if (topicConcepts.length > 0) {
      const hay = `${t.id} ${t.title} ${t.project} ${t.requester} ${t.waiting_on_me} ${t.notes} ${t.source_id ?? ""}`;
      const hits = matchConcepts(tokenize(hay), topicConcepts);
      if (hits >= minTopicHits) {
        score += 100 + hits * 20 + (projMatch ? 30 : 0);
      }
    } else if (projMatch) {
      const isJira = (t.source_id ?? "").startsWith("jira:");
      if (!isJira) score += 60;
      else if (t.tier && activeTiers.has(t.tier)) score += 25;
    }

    if (score > 0) scoredTasks.push({ task: t, score, index: i });
  }
  scoredTasks.sort((a, b) => b.score - a.score || a.index - b.index);
  const openTasks = scoredTasks.slice(0, 12).map((x) => x.task);

  // Filter Waiting on Others by provenance, topic, or general project series.
  const waitingOnOthers = b.waiting_on_others
    .filter((w) => {
      if ((noteSources.get(w.id) ?? []).some((s) => allLinkedSources.has(s))) return true;
      const tokens = tokenize(`${w.title} ${w.who}`);
      if (topicConcepts.length > 0) return matchConcepts(tokens, topicConcepts) >= minTopicHits;
      if (projectConcept) return conceptMatches(tokens, projectConcept);
      return false;
    })
    .slice(0, 10);

  // Filter Related Notes (info/announcement/learning) tightly by provenance or topic.
  const allNotes: NoteView[] = [...b.notes.info, ...b.notes.announcement, ...b.notes.learning];
  const notes = allNotes
    .filter((n) => {
      if ((noteSources.get(n.id) ?? []).some((s) => allLinkedSources.has(s))) return true;
      if (topicConcepts.length > 0) {
        const tokens = tokenize(n.title);
        const hits = matchConcepts(tokens, topicConcepts);
        if (hits < minTopicHits) return false;
        return !projectConcept || conceptMatches(tokens, projectConcept);
      }
      return false;
    })
    .slice(0, 6);

  // Recently completed tasks (30d) matching provenance or topic/project, excluding RSVP tasks.
  const closedQuery = topicConcepts.length
    ? topicConcepts.map((c) => c[0] ?? "").join(" ")
    : matchedProject?.shorthand || "";
  const closedSearch = closedQuery
    ? await search(ws, settings, {
        q: closedQuery,
        status: "closed",
        closedBetween: [new Date(nowMs - 30 * 86_400_000).toISOString(), new Date(nowMs).toISOString()],
        limit: 12,
      })
    : { tasks: [] as TaskView[] };
  const recentlyClosed = closedSearch.tasks.filter((t) => !isRsvpTask(t)).slice(0, 8);

  return {
    query: eventTitle,
    event: {
      id: eventKey,
      title: eventTitle,
      start: eventStart,
      end: eventEnd,
      day: eventStart.slice(0, 10),
      all_day: Boolean(payload.all_day),
      rsvp: asText(payload.my_rsvp),
      organizer: asText(payload.organizer),
      attendees: Array.isArray(payload.attendees)
        ? payload.attendees.filter((a): a is string => typeof a === "string")
        : [],
      link: asText(payload.link),
      meet_link: asText(payload.meet_link),
      location: asText(payload.location),
      project: matchedProject?.shorthand || matchedProject?.name || "",
      series_docs: seriesDocs,
    },
    series_meetings: seriesMeetings,
    meetings: relatedMeetings,
    open_tasks: openTasks,
    recently_closed_tasks: recentlyClosed,
    waiting_on_others: waitingOnOthers,
    notes,
    personal_notes: personalNotes,
    upcoming_meetings: [],
  };
}
