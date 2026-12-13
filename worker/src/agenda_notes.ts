import type { AgendaNote } from "../../shared/types.ts";
import { type Db, str } from "./db.ts";
import { CURRENT_CALENDAR } from "./google.ts";

// Drive renders each Docs tab with a "# TAB:" header. Only return a named
// note tab, never the entire document or a summary generated from a transcript.
function noteTab(markdown: string) {
  let full: string | undefined;
  for (const section of markdown.split(/(?:^|\n\n---\n\n)# TAB: /).slice(1)) {
    const newline = section.indexOf("\n");
    if (newline < 0) continue;
    const heading = section
      .slice(0, newline)
      .replace(/^[^\p{L}\p{N}]*/u, "")
      .trim();
    if (!/^(?:(?:quick|full) )?notes?$/i.test(heading)) continue;
    const body = section
      .slice(newline + 1)
      .split(/^# TAB:|^#{1,6}[ \t]+(?:.*?[ \t])?transcript\b/im, 1)[0]
      ?.trim()
      .replace(/\n+---$/, "");
    if (!body || body === "---") continue;
    if (/^quick/i.test(heading)) return { kind: "quick", body } as const;
    full ??= body;
  }
  return full ? ({ kind: "full", body: full } as const) : null;
}

export async function agendaNotes(ws: Db, event: string): Promise<AgendaNote[]> {
  // A recurring template may attach the same document to many events. Reject
  // ambiguous ownership before restricting to the requested calendar or series.
  const rows = await ws.all(
    `WITH calendar AS (
       SELECT source_key, thread_id, container, item_timestamp, payload_json
       FROM raw_items WHERE source_type = 'calendar' AND ${CURRENT_CALENDAR} AND json_valid(payload_json)
     ), owned AS (
       SELECT d.value AS file_id, min(source_key) AS source_key
       FROM calendar, json_each(payload_json, '$.attached_doc_ids') d
       WHERE json_type(payload_json, '$.attached_doc_ids') = 'array' AND d.type = 'text'
       GROUP BY d.value HAVING count(DISTINCT source_key) = 1
     )
     SELECT c.source_key, substr(json_extract(c.payload_json, '$.start'), 1, 10) AS day,
            t.file_id, t.title, substr(t.raw_markdown, 1, 32000) AS tabs
     FROM calendar a JOIN calendar c ON a.container = c.container AND
       (c.source_key = a.source_key OR (trim(a.thread_id) <> '' AND a.thread_id = c.thread_id
          AND julianday(c.item_timestamp) < julianday(a.item_timestamp)))
     JOIN owned ON owned.source_key = c.source_key
     JOIN transcripts t ON t.file_id = owned.file_id
     WHERE a.source_key = ? AND trim(a.container) <> ''
       AND json_extract(a.payload_json, '$.status') <> 'cancelled'
       AND json_extract(c.payload_json, '$.status') <> 'cancelled'
       AND json_extract(a.payload_json, '$.my_rsvp') IS NOT 'declined'
       AND json_extract(c.payload_json, '$.my_rsvp') IS NOT 'declined'
       AND julianday(c.item_timestamp) <= julianday('now') AND t.status <> 'auto_skipped'
     ORDER BY julianday(c.item_timestamp) DESC, c.source_key, t.file_id LIMIT 32`,
    [event],
  );
  const notes = new Map<string, AgendaNote>();
  for (const row of rows) {
    const date = str(row.day);
    const id = str(row.file_id);
    const key = str(row.source_key);
    if (!/^[\w-]+$/.test(id) || !/^\d{4}-\d\d-\d\d$/.test(date)) continue;
    const stamps = str(row.title).match(/\b\d{4}[-/]\d{2}[-/]\d{2}(?=\b|T\d)/g);
    if (stamps && (stamps.length !== 1 || stamps[0]?.replaceAll("/", "-") !== date)) continue;
    const tab = noteTab(str(row.tabs));
    if (!tab || (notes.has(key) && (tab.kind === "full" || notes.get(key)?.kind === "quick"))) continue;
    notes.set(key, { ...tab, date, link: `https://docs.google.com/document/d/${id}` });
  }
  return [...notes.values()].slice(0, 8);
}
