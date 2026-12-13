import type { NoteBlock, NoteBullet, NoteInline } from "./types/context";

/** Remove Google Meet's trailing timestamp and "Notes by Gemini" suffix when date is shown separately. */
export function cleanMeetingTitle(title: string): string {
  const stripped = title
    .replace(
      /\s*[–—-]\s*\d{4}[/-]\d{2}[/-]\d{2}(?:\s+\d{2}:\d{2}(?::\d{2})?)?(?:\s+GMT[+-]\d{2}:?\d{2})?(?:\s*[–—-]\s*Notes by Gemini)?\s*$/i,
      "",
    )
    .replace(/\s*[–—-]\s*Notes by Gemini\s*$/i, "")
    .trim();
  return stripped || title;
}

const INLINE_TOKEN = /\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;

function parseInline(text: string, prefix: string): NoteInline[] {
  const spans: NoteInline[] = [];
  let cursor = 0;
  let seq = 0;
  for (const match of text.matchAll(INLINE_TOKEN)) {
    const start = match.index ?? 0;
    if (start > cursor) spans.push({ id: `${prefix}-t${seq++}`, kind: "text", text: text.slice(cursor, start) });
    if (match[1]) spans.push({ id: `${prefix}-b${seq++}`, kind: "bold", text: match[1] });
    else if (match[2] && match[3]) {
      spans.push({ id: `${prefix}-l${seq++}`, kind: "link", label: match[2], href: match[3] });
    }
    cursor = start + match[0].length;
  }
  if (cursor < text.length) spans.push({ id: `${prefix}-t${seq++}`, kind: "text", text: text.slice(cursor) });
  return spans.length ? spans : [{ id: `${prefix}-t0`, kind: "text", text }];
}

function parseBullet(raw: string, id: string): NoteBullet {
  // Gemini Next steps format: `[Person Name] Do something...`
  const lead = /^\[([^[\]]{2,60})\]\s+(.+)$/.exec(raw);
  if (lead?.[1] && lead[2]) {
    return { id, owner: lead[1].trim(), spans: parseInline(lead[2].trim(), id) };
  }
  return { id, owner: "", spans: parseInline(raw, id) };
}

/** Parse cleaned Gemini note-tab Markdown into safe, structured UI blocks without raw HTML. */
export function parseNoteBlocks(markdown: string): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  let pendingList: NoteBullet[] = [];
  let pendingParagraph: string[] = [];
  let blockSeq = 0;

  const flushParagraph = () => {
    if (!pendingParagraph.length) return;
    const id = `p-${blockSeq++}`;
    blocks.push({ id, kind: "paragraph", spans: parseInline(pendingParagraph.join(" "), id) });
    pendingParagraph = [];
  };
  const flushList = () => {
    if (!pendingList.length) return;
    blocks.push({ id: `ul-${blockSeq++}`, kind: "list", items: pendingList });
    pendingList = [];
  };

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line === "---") {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading?.[1] && heading[2]) {
      flushParagraph();
      flushList();
      const level = heading[1].length <= 2 ? 2 : 3;
      blocks.push({ id: `h-${blockSeq++}`, kind: "heading", level, text: heading[2].replace(/\*\*/g, "").trim() });
      continue;
    }
    const bullet = /^(?:[-*•]|\d+\.)\s+(.+)$/.exec(line);
    if (bullet?.[1]) {
      flushParagraph();
      pendingList.push(parseBullet(bullet[1].trim(), `li-${blockSeq}-${pendingList.length}`));
      continue;
    }
    flushList();
    pendingParagraph.push(line);
  }
  flushParagraph();
  flushList();
  return blocks;
}
