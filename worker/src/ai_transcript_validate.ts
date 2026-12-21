import { isMap, isScalar, isSeq, Lexer, parseDocument, Scalar } from "yaml";

// Worker-private, stage-local validator. The receipt store binds the original
// committed source, render, reply digest, and active claim before using it.
type Source = Readonly<{ sourceId: string; body: string; reply: string }>;
const utf8 = new TextEncoder();
const LIMIT = 32768;
const GROUPS = ["decisions", "my_action_items", "waiting_on_others", "open_questions"] as const;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Python splitlines includes these separators.
const lines = (s: string) => s.split(/\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/u);
// Python str.strip includes NEL and U+001C..U+001F. BOM is rejected, not stripped.
// biome-ignore lint/suspicious/noControlCharactersInRegex: deliberately match Python str.strip controls.
const trim = (s: string) => s.replace(/^[\s\u001c-\u001f\u0085]+|[\s\u001c-\u001f\u0085]+$/gu, "");
// Python `str.isalnum` (Unicode 15.1) is the grounding authority. A newer
// V8 Unicode release could otherwise introduce speakers or word boundaries
// that Python does not recognize. Generate/check this table with the fixture script.
const ALNUM_DATA = [
  "1c 9 7 p 6 p 1b 0 7 1 1 0 3 1 1 2 1 m 1 u 1 cp 4 b e 4 7 0 1 0 3l 4 1 1 2 3 1 0 6 0 1 2 1 0 1 j 1 2a 1 3u 8",
  "4l 1 11 2 0 6 14 1z q 4 3 19 16 l 9 4 1 1 2q 1 0 f 1 7 e 2 0 g 0 1 t t 2g b 0 e 16 9 1 4 0 5 l 4 0 9 0 3 0 n",
  "o 7 a 5 n 1 5 h 15 1m 1h 3 0 i 0 7 9 4 9 1 f 4 7 2 1 2 l 1 6 1 0 3 3 3 0 g 0 d 1 1 2 4 b 2 5 2 0 8 5 4 1 2 l",
  "1 6 1 1 1 1 1 1 v 3 1 0 7 9 2 2 g 8 1 2 1 l 1 6 1 1 1 4 3 0 i 0 f 1 4 9 9 0 b 7 2 1 2 l 1 6 1 1 1 4 3 0 u 1",
  "1 2 4 9 1 6 b 0 1 5 3 2 1 3 3 1 1 0 1 1 3 1 3 2 3 b m 0 l c i 7 1 2 1 m 1 f 3 0 q 2 2 0 2 1 4 9 8 6 1 0 4 7",
  "1 2 1 m 1 9 1 4 3 0 v 1 1 1 4 9 1 1 h 8 1 2 1 14 2 0 g 0 5 2 1 9 4 i 1 5 5 h 3 n 1 8 1 0 2 6 v 9 h 1b 1 1 c",
  "6 9 9 13 1 1 0 1 4 1 n 1 0 1 9 1 1 9 0 2 4 1 0 9 9 2 3 w 0 v j c 7 1 z r 4 37 16 k a 6 5 4 3 3 0 3 1 7 2 4 c",
  "c 0 1 9 6 11 1 0 5 0 2 16 1 98 1 3 2 6 1 0 1 3 2 14 1 3 2 w 1 3 2 6 1 0 1 3 2 e 1 1k 1 3 2 1u e j 3 f g 2d 2",
  "5 3 h7 2 g 1 p 5 22 3 a 7 h d i e h e c 1 2 f 1f z 0 4 0 3 9 6 9 m 9 6 2g 7 4 2 x 1 0 5 1x a u 13 13 2 4 b",
  "17 4 p 6 a 11 m 9 1g 17 9 6 9 d 0 2l 1a h 7 3 9 15 t d 1j q z s 9 3 1c 2 8 7 16 2 2 15 3 1 5 1 1 3 0 5 5b 1s",
  "7p 2 5 2 11 2 5 2 7 1 0 1 0 1 0 1 u 2 1g 1 6 1 0 3 2 1 6 3 3 2 5 4 c 5 2 1 6 37 1 2 5 5 a 6 c 2t 0 4 0 2 9 1",
  "0 3 4 6 0 1 0 1 0 1 3 1 a 2 3 5 4 4 0 1 1l k6 1n 26 l hi t vg 6c 6 3 3 1 9 0 2 11 1 0 5 0 2 1j 7 0 g m 9 6 1",
  "6 1 6 1 6 1 6 1 6 1 6 1 6 28 0 d1 2 p 8 7 4 2 4 4 2d 6 2 1 2h 1 3 5 16 1 2l 3 3 a v 1c f w 9 u 7 1 e w 9 13",
  "e 8w 533 1s h3g 1v 19 2 7g 3 r k 1a g u 2 27 13 8 2 2u 2 1r 5 1 1 0 1 4 o f 1 2 1 3 1 m d 5 a 1f e 1d s 9 o",
  "5 3 0 1 1 1 11 a m p s 7 1a s a 6 4 1 o 1 14 n 2 1 7 4 9 6 m 3 0 3 1d 1 0 3 1 2 4 2 0 1 0 o 2 2 a 7 2 c 5 2",
  "5 2 5 9 6 1 6 1 16 1 d 6 36 d 9 6 8mb c m 4 1c 6is a5 2 2x 12 6 c 4 5 0 1 9 1 c 1 4 1 0 1 1 1 1 1 2z x a2 i",
  "1r 2 1h 14 b 38 4 1 3q j 9 7 p 6 p b 2g 3 5 2 5 2 5 2 2 z b 1 p 1 i 1 1 1 e 2 d y 3e c 18 c 1k h 1 6s s 3 1c",
  "g q 4 z 9 t 5 11 a t 2 z 4 7 1 4 16 4d 2 9 6 z 4 z 4 13 8 1f c a 1 e 1 6 1 1 1 a 1 e 1 6 1 1 1v 8m 9 l a 7 o",
  "5 1 15 1 8 1x 5 2 0 1 17 1 1 3 0 2 m 2 u 2 11 8 8 1c i 1 1 5 w 4 p 1y 1j 4 j 2 1a f 3 1 2 1 s a 8 n u 1 v w",
  "7 1 r 6 4 g 1h a l 2 q 5 p n 6 28 20 1j 1e d 1e 7 15 c 9 86 u 1 15 6 1 26 13 8 l b 3 r h 1a r k m c 1g q t 1",
  "1 2 0 d 18 w o 7 9 9 z f 9 4 0 2 0 8 y 3 0 c 1b e 3 b a 1 0 4 j b h 1 o j 1 1r 6 1 0 1 3 1 e 1 9 7 1a h 9 b",
  "7 2 1 2 l 1 6 1 1 1 4 3 0 i 0 c 4 4e 1g i 3 5 9 5 2 u 1b k 1 1 0 8 9 4m 1a 15 3 10 1b k 0 b 9 12 16 d 0 7 9",
  "1i q l b 4 6 55 17 38 2a c 7 2 0 2 7 1 1 1 n f 0 1 0 e 9 1y 7 2 12 g 0 1 0 s 0 a 13 7 0 l 0 b 19 j 0 i 20 7b",
  "8 1 10 h 0 f s 5 t 34 6 1 1 1 11 l 0 9 9 6 5 1 1 1 v e 0 7 9 8m i f 0 1 c 1 x s 9 2e 0 f k 17 pl 2u 32 h 5f",
  "218 2o f tr h 5 33t g6 6nt fs 7 u 1 9 6 26 1 9 6 t i 1b g 3 c 9 1 6 1 k 5 i j4 2e 2x 22 5 0 1u c 1s 1 1 0 s",
  "4qf 8 yd 16 8 6w7 3 1 6 1 1 1 82 f 0 t 2 2 0 e 3 8 az 1s4 2y 5 c 3 8 7 9 4di j c j 30 o 3r 2c 1 1y 1 1 2 0 2",
  "1 2 3 1 b 1 0 1 6 1 1s 1 3 2 7 1 6 1 r 1 3 1 4 1 0 3 6 1 9f 2 o 1 o 1 u 1 o 1 u 1 o 1 u 1 o 1 u 1 o 1 7 2 1d",
  "1ds u 6 5 79 1p 42 18 a 6 2 9 4 0 8x t i 17 4 9 d2 r 4 9 km 6 1 3 1 1 1 e 1 5g 2 8 1c 1v 7 0 4 9 lz 1m 1 2 1",
  "3 24 18 1 e 5e 3 1 q 1 1 1 0 2 0 1 9 1 3 1 0 1 0 6 0 4 0 1 0 1 0 1 2 1 1 1 0 2 0 1 0 1 0 1 0 1 0 1 1 1 0 2 3",
  "1 6 1 3 1 3 1 0 1 9 1 g 5 2 1 4 1 g g4 c 25f 9 sm wyn w 37d 6 65 2 4g1 e 5rk f h9 1wi f1 15u 3t6 5 38f",
].join(" ");

const ALNUM_RANGES: [number, number][] = [];
{
  let prev = -1;
  const data = ALNUM_DATA.split(" ").map((v) => Number.parseInt(v, 36));
  for (let i = 0; i < data.length; i += 2) {
    const from = prev + 1 + (data[i] ?? 0);
    prev = from + (data[i + 1] ?? 0);
    ALNUM_RANGES.push([from, prev]);
  }
}

function alnum(s: string) {
  for (const cp of s) {
    const n = cp.codePointAt(0) ?? 0;
    let lo = 0;
    let hi = ALNUM_RANGES.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const range = ALNUM_RANGES[mid];
      if (!range) reject();
      if (n < range[0]) hi = mid - 1;
      else if (n > range[1]) lo = mid + 1;
      else return true;
    }
  }
  return false;
}

function reject(): never {
  throw new Error("invalid transcript");
}

function bounded(s: unknown, bytes: number): s is string {
  return (
    typeof s === "string" && s.length > 0 && s.length <= bytes && s.isWellFormed() && utf8.encode(s).length <= bytes
  );
}

// Plain YAML or one entire fenced YAML document. Never pick between
// contradictory output blocks or treat explanatory prose as another document.
function yamlBody(raw: string) {
  if (!raw.includes("```")) return raw;
  const m = /^[ \t]*```(?:ya?ml)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*(?:\r?\n)?$/iu.exec(raw);
  if (!m?.[1] || m[1].includes("```") || !/^file_id[ \t]*:/mu.test(m[1])) reject();
  return m[1];
}

// The Python loader gives tabs, non-ASCII line breaks and nonprintable input
// different scanner semantics. Keep generated YAML in a common safe subset;
// ordinary Unicode scalar content and escaped tab/line breaks still work.
function portableYaml(body: string) {
  for (const ch of body) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp < 32 && cp !== 10 && cp !== 13) ||
      (cp >= 0x7f && cp < 0xa0) ||
      [0x2028, 0x2029, 0xfeff, 0xfffe, 0xffff].includes(cp)
    )
      return false;
  }
  return true;
}

// JSON permits literal NEL and line separators inside strings; YAML can fold
// them or reject C1/noncharacter codepoints. Escape these deliberately so a
// downstream *legacy YAML reader* obtains exactly the independently validated text.
// biome-ignore-start lint/suspicious/noControlCharactersInRegex: preserve escaped C1 controls exactly across YAML and JSON.
function canonicalEffect(data: Record<string, unknown>) {
  return JSON.stringify(data).replace(
    /[\u007f-\u009f\u2028\u2029\ufffe\uffff]/gu,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

// biome-ignore-end lint/suspicious/noControlCharactersInRegex: end of cross-language escaping.

// Allow room for PyYAML's more verbose escaping, indentation and wrapping.
// The actual persisted compact JSON is separately bounded as UTF-8.
function pythonSizeBudget(output: string, nodes: number) {
  const bytes = utf8.encode(output).length;
  let cap = bytes + 12 * nodes + 64 + Math.ceil(bytes / 80);
  for (const ch of output) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp > 0xffff)
      cap += 6; // UTF-8 four bytes vs Python \Uxxxxxxxx
    else if (cp >= 0x80) cap += 7;
    else if (ch === "\\")
      cap += 8; // escaped line break / continuation indentation
    else if (ch === "'") cap += 1; // doubled inside PyYAML single-quoted text
  }
  return cap <= LIMIT;
}

function iso(s: unknown): s is string {
  if (typeof s !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(s) || s.startsWith("0000")) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.valueOf()) && d.toISOString().slice(0, 10) === s;
}

// Parse structure using the failsafe schema, then resolve only the implicit
// tags that the legacy PyYAML SafeLoader recognizes. Its numeric/timestamp
// resolver differs from npm yaml's YAML 1.1 schema. Only day-only dates and
// null can ever be useful here; all other implicit nontext values fail closed.
const PLAIN_NON_TEXT = [
  /^(?:yes|Yes|YES|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/u,
  /^[-+]?(?:0b[01_]+|0[0-7_]+|0|[1-9][0-9_]*|0x[0-9a-fA-F_]+|[1-9][0-9_]*(?::[0-5]?[0-9])+)$/u,
  /^(?:[-+]?[0-9][0-9_]*\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/u,
  /^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt]|[ \t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?$/u,
  /^(?:<<|=|!|&|\*)$/u,
];

function scalar(node: Scalar) {
  if (typeof node.value !== "string") reject();
  const s = node.value;
  if (node.type !== Scalar.PLAIN) return s; // Quoted and block text never resolves implicitly.
  if (s === "" || s === "~" || s === "null" || s === "Null" || s === "NULL") return null;
  if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(s)) return iso(s) ? { date: s } : reject();
  if (PLAIN_NON_TEXT.some((type) => type.test(s))) reject();
  return s;
}

// Never call toJS on unvalidated trees. Read only the permitted scalar, list,
// and string-keyed map shapes; reject tags, anchors, aliases, complex keys.
function value(node: unknown, depth: number, count: { n: number }): unknown {
  if (++count.n > 2000 || depth > 8 || !(isMap(node) || isSeq(node) || isScalar(node)) || node.tag || node.anchor)
    reject();
  if (isScalar(node)) return scalar(node);
  if (isSeq(node)) return node.items.map((x) => value(x, depth + 1, count));
  const map = new Map<string, unknown>();
  for (const { key, value: v } of node.items) {
    if (++count.n > 2000 || !isScalar(key) || key.tag || key.anchor) reject();
    const name = scalar(key);
    if (typeof name !== "string" || map.has(name)) reject();
    map.set(name, value(v, depth + 1, count));
  }
  return map;
}

function mapOf(v: unknown, allowed: readonly string[]): Map<string, unknown> {
  if (!(v instanceof Map) || [...v.keys()].some((k) => !allowed.includes(k))) reject();
  return v;
}

function text(v: unknown, required = true): string {
  if (
    typeof v !== "string" ||
    !v.isWellFormed() ||
    v.includes("\uFEFF") ||
    v.includes("\u0085") ||
    (required && !trim(v))
  )
    reject();
  return v;
}
function date(v: unknown): string {
  if (iso(v)) return v;
  if (v && typeof v === "object" && "date" in v && iso(v.date)) return v.date;
  return reject();
}

function turn(line: string): [string, string] | null {
  const m = /^(?:\*\*)?([^:*\r\n]+?)(?:\*\*)?:(?:\*\*)?[ \t]+(.+)$/u.exec(trim(line));
  if (!m?.[1] || !m[2]) return null;
  const speaker = trim(m[1]).replace(/['’]s Presentation$/u, "");
  return alnum(speaker) && alnum(m[2]) ? [speaker, m[2]] : null;
}

function spokenTurns(body: string) {
  const source = lines(body);
  const tabs: { i: number; name: string }[] = [];
  for (const [i, s] of source.entries()) {
    const m = /^# TAB:[ \t]*(.+)$/iu.exec(s);
    if (m?.[1]) tabs.push({ i, name: trim(m[1]).toLowerCase().replaceAll("ſ", "s") });
  }
  let subset = source;
  if (tabs.length) {
    const candidates = tabs.filter((t) => t.name === "transcript");
    if (candidates.length !== 1 || !candidates[0]) return [];
    const i = candidates[0].i;
    subset = source.slice(i + 1, tabs.find((t) => t.i > i)?.i);
  }
  return subset.map(turn).filter((v): v is [string, string] => !!v);
}

function grounded(quote: string, turns: readonly [string, string][]) {
  if (lines(quote).length !== 1) return false;
  const q = turn(quote);
  if (!q) return false;
  const [speaker, words] = q;
  const points = [...words];
  const leftWord = alnum(points[0] ?? "");
  const rightWord = alnum(points.at(-1) ?? "");
  for (const [name, line] of turns) {
    if (speaker !== name) continue;
    for (let i = line.indexOf(words); i !== -1; i = line.indexOf(words, i + words.length)) {
      const c = line.charCodeAt(i - 1);
      const before = line.slice(Math.max(0, i - (c >= 0xdc00 && c <= 0xdfff ? 2 : 1)), i);
      const next = line.codePointAt(i + words.length);
      const after = next === undefined ? "" : String.fromCodePoint(next);
      if (!(alnum(before) && leftWord) && !(alnum(after) && rightWord)) return true;
    }
  }
  return false;
}

function extracted(source: Source, tree: unknown) {
  const root = mapOf(tree, ["file_id", "meeting_title", "meeting_date", "summary", ...GROUPS]);
  if (text(root.get("file_id")) !== source.sourceId) reject();
  const result: Record<string, unknown> = { file_id: source.sourceId };
  if (root.has("meeting_title")) result.meeting_title = text(root.get("meeting_title"));
  if (root.has("meeting_date")) result.meeting_date = date(root.get("meeting_date"));
  result.summary = text(root.get("summary"));
  const turns = spokenTurns(source.body);
  for (const name of GROUPS) {
    const list = root.get(name);
    if (!Array.isArray(list)) reject();
    result[name] = list.map((entry) => {
      if (name === "decisions" || name === "open_questions") return text(entry);
      const key = name === "my_action_items" ? "task" : "item";
      const fields = mapOf(entry, [key, "owner", "requester", "quote", "due"]);
      const item: Record<string, unknown> = { [key]: text(fields.get(key)) };
      for (const field of ["owner", "requester"]) if (fields.has(field)) item[field] = text(fields.get(field), false);
      if (name === "my_action_items" || fields.has("quote")) {
        const q = text(fields.get("quote"));
        if (!grounded(q, turns)) reject();
        item.quote = q;
      }
      if (fields.has("due")) item.due = fields.get("due") === null ? null : date(fields.get("due"));
      return item;
    });
  }
  return result;
}

/** Return canonical JSON (valid YAML) as a private transcript effect, or fail closed. */
export async function validateHostedTranscript(source: Source): Promise<string | null> {
  try {
    if (
      !bounded(source.sourceId, 2048) ||
      trim(source.sourceId) !== source.sourceId ||
      !bounded(source.body, 8192) ||
      !trim(source.body) ||
      source.body.includes("\uFEFF") ||
      !bounded(source.reply, LIMIT)
    )
      return null;
    // PyYAML treats an isolated CR as a YAML line break; npm yaml only
    // reliably treats LF/CRLF that way. Normalize physical, not escaped, breaks.
    const body = yamlBody(source.reply).replace(/\r\n?/gu, "\n");
    // The two scanners fold blank lines after escaped physical continuations
    // differently. This subset needs no such continuation, so fail closed.
    if (/^%/mu.test(body) || /\\\n[ ]*\n/u.test(body) || !portableYaml(body)) return null;
    // Preflight token and flow depth bounds before allocating the document tree.
    let tokens = 0,
      flow = 0;
    for (const token of new Lexer().lex(body)) {
      if (++tokens > 8192) return null;
      if ((token === "[" || token === "{") && ++flow > 8) return null;
      if (token === "]" || token === "}") --flow;
    }
    const doc = parseDocument(body, {
      version: "1.1",
      schema: "failsafe",
      strict: true,
      uniqueKeys: true,
      prettyErrors: false,
    });
    if (doc.errors.length || doc.warnings.length) return null;
    const count = { n: 0 };
    const res = canonicalEffect(extracted(source, value(doc.contents, 0, count)));
    return bounded(res, LIMIT) && pythonSizeBudget(res, count.n) ? res : null;
  } catch {
    return null; // Never emit YAML, source material or parser diagnostics.
  }
}
