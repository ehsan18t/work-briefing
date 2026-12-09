// Typo-tolerant task search, shared by the Worker (API and MCP) and the web app.
// Every query word must match a word in the task: exactly, as a prefix, inside a longer word,
// or within a small edit distance (1 typo for 4 to 6 letters, 2 for longer words).

export type SearchDoc = { id: string; title: string; project: string; notes: string; source_id?: string | null };

type Field = { words: string[]; weight: number };
export type Indexed = { fields: Field[]; title: string; id: string };

const NOTES_CHARS = 2000;

export function normalize(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

/** Task IDs (T-012, t12, T012) all become "t12". */
function idKey(s: string): string | null {
  const m = /^t-?0*(\d+)$/i.exec(s.trim());
  return m ? `t${m[1]}` : null;
}

export function words(s: string): string[] {
  return normalize(s)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** `notesChars` caps how much of the notes is searched; the Worker uses less to stay within its CPU budget. */
/** The three-letter pieces of a word, as the database's trigram index stores them. */
export function trigrams(word: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 3 <= word.length; i++) out.push(word.slice(i, i + 3));
  return out;
}

export function index(d: SearchDoc, notesChars = NOTES_CHARS): Indexed {
  const id = idKey(d.id) ?? normalize(d.id);
  return {
    id,
    title: words(d.title).join(" "),
    fields: [
      { words: words(d.title), weight: 1 },
      { words: words(d.project), weight: 0.8 },
      { words: [...words(d.source_id ?? ""), id], weight: 0.7 },
      { words: words(d.notes.slice(0, notesChars)), weight: 0.5 },
    ],
  };
}

function maxEdits(n: number): number {
  return n <= 3 ? 0 : n <= 6 ? 1 : 2;
}

/** Optimal string alignment distance (adjacent swaps count as one edit); returns max + 1 when over. */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, (prev2[j - 2] ?? 0) + 1);
      cur.push(v);
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length] ?? max + 1;
}

/** How well one query word matches one task word, from 0 (no match) to 1 (exact). */
export function wordScore(q: string, w: string): number {
  if (w === q) return 1;
  if (w.startsWith(q)) return q.length === 1 ? 0.5 : 0.9;
  if (q.length >= 3 && w.includes(q)) return 0.7;
  const k = maxEdits(q.length);
  if (!k) return 0;
  const whole = distance(q, w, k);
  if (whole <= k) return 0.8 - 0.15 * whole;
  // A typo in a word still being typed: "brifi" for "briefing".
  if (w.length > q.length) {
    let part = k + 1;
    for (let n = q.length - k; n <= Math.min(q.length + k, w.length - 1); n++) {
      part = Math.min(part, distance(q, w.slice(0, n), k));
    }
    if (part <= k) return 0.65 - 0.15 * part;
  }
  return 0;
}

export type Query = { words: string[]; phrase: string; id: string | null };

export function parse(q: string): Query {
  const trimmed = q.trim();
  return { words: words(trimmed), phrase: words(trimmed).join(" "), id: idKey(trimmed) };
}

/** Scores one task against a parsed query; 0 means it does not match. `memo` caches word scores across tasks. */
export function score(q: Query, doc: Indexed, memo: Map<string, number>[] = []): number {
  if (q.id && doc.id === q.id) return 10;
  if (!q.words.length) return 0;
  let total = 0;
  for (const [i, qw] of q.words.entries()) {
    let best = 0;
    let seen = memo[i];
    if (!seen) {
      seen = new Map();
      memo[i] = seen;
    }
    for (const f of doc.fields) {
      for (const w of f.words) {
        let s = seen.get(w);
        if (s === undefined) {
          s = wordScore(qw, w);
          seen.set(w, s);
        }
        if (s * f.weight > best) best = s * f.weight;
        if (best >= f.weight) break;
      }
    }
    if (!best) return 0;
    total += best;
  }
  let result = total / q.words.length;
  if (q.phrase && doc.title.includes(q.phrase)) result += 0.5;
  if (q.phrase && doc.title.startsWith(q.phrase)) result += 0.25;
  return result;
}

/** Ranks items by match, best first; ties keep their input order. An empty query returns them unchanged. */
export function rank<T>(query: string, items: T[], doc: (item: T) => Indexed): T[] {
  const q = parse(query);
  if (!q.words.length && !q.id) return items;
  const memo: Map<string, number>[] = [];
  return items
    .map((item, i) => ({ item, i, s: score(q, doc(item), memo) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.item);
}
