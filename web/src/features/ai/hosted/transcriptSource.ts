const DOCS_PREFIX = "https://docs.google.com/document/d/";
const DOCS_SUFFIX = "/edit";

// Literal matches only. No URL resolution, decoding, navigation or external browser lookup.
export function isTranscriptSourceId(input: string) {
  return /^[A-Za-z0-9_-]{1,200}(?![\s\S])/.test(input);
}

export function normalizeTranscriptSource(input: string) {
  const id =
    input.startsWith(DOCS_PREFIX) && input.endsWith(DOCS_SUFFIX)
      ? input.slice(DOCS_PREFIX.length, -DOCS_SUFFIX.length)
      : input;
  return isTranscriptSourceId(id) ? id : null;
}
