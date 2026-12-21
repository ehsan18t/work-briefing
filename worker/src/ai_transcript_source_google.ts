// A narrow, read-only counterpart to connectors/drive.py's SINGLE-tab Markdown export.
// This is a trusted Worker port, not an HTTP endpoint. No caller-selected URLs, retries,
// calendar/title discovery, alternate account, partial Docs export, or unfenced read.
const docMime = "application/vnd.google-apps.document";
export const driveId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(v);
export type Reader = (url: string, init: RequestInit) => Promise<Response>;
const enc = new TextEncoder();
const deny = (): never => {
  throw new Error("Transcript source not verified");
};
async function read(reader: Reader, url: string, token: string, cap: number): Promise<string> {
  const res = await reader(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (res.status !== 200 || res.redirected || (res.url && res.url !== url)) return deny();
  return readBoundedGoogleResponse(res, cap);
}
export async function readBoundedGoogleResponse(res: Response, cap: number): Promise<string> {
  if (!res.body) return deny();
  const declared = res.headers.get("Content-Length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > cap)) {
    await res.body.cancel();
    return deny();
  }
  const r = res.body.getReader(),
    bytes = new Uint8Array(cap);
  let size = 0;
  try {
    while (true) {
      const x = await r.read();
      if (x.done) break;
      if (size + x.value.byteLength > cap) {
        await r.cancel();
        return deny();
      }
      bytes.set(x.value, size);
      size += x.value.byteLength;
    }
  } finally {
    r.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
}
function object(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
// File visibility alone is insufficient; verify that the authenticated account can
// still read/export the exact independently verified direct Drive document.
export async function isCurrentDriveTranscript(
  reader: Reader,
  token: string,
  expected: { sourceId: string; folderId: string; sourceRevision: string; driveVersion: string },
): Promise<boolean> {
  const { sourceId, folderId, sourceRevision, driveVersion } = expected;
  if (
    !driveId(sourceId) ||
    !driveId(folderId) ||
    !sourceRevision ||
    sourceRevision.length > 128 ||
    !/^\d{1,20}$/.test(driveVersion) ||
    !token ||
    token.length > 8192 ||
    /[\s\p{Cc}]/u.test(token)
  )
    return false;
  const row: unknown = JSON.parse(
    await read(
      reader,
      `https://www.googleapis.com/drive/v3/files/${sourceId}?supportsAllDrives=true&fields=id,mimeType,parents,trashed,modifiedTime,version,capabilities(canDownload)`,
      token,
      65536,
    ),
  );
  return (
    object(row) &&
    row.id === sourceId &&
    row.mimeType === docMime &&
    row.trashed === false &&
    row.modifiedTime === sourceRevision &&
    row.version === driveVersion &&
    Array.isArray(row.parents) &&
    row.parents.length === 1 &&
    row.parents[0] === folderId &&
    object(row.capabilities) &&
    row.capabilities.canDownload === true
  );
}
export async function readDrivePermissionId(reader: Reader, token: string) {
  if (!token || token.length > 8192 || /[\s\p{Cc}]/u.test(token)) return deny();
  const row: unknown = JSON.parse(
    await read(reader, "https://www.googleapis.com/drive/v3/about?fields=user(permissionId)", token, 65536),
  );
  return object(row) && object(row.user) && driveId(row.user.permissionId) ? row.user.permissionId : deny();
}
export async function readDirectTranscript(
  reader: Reader,
  token: string,
  accountId: string,
  sourceId: string,
  folders: string[],
  excluded: string[],
) {
  if (
    !driveId(accountId) ||
    !driveId(sourceId) ||
    !token ||
    token.length > 8192 ||
    /[\s\p{Cc}]/u.test(token) ||
    !folders.length ||
    !folders.every(driveId)
  )
    return deny();
  const get = async (url: string) => JSON.parse(await read(reader, url, token, 65536)) as unknown;
  const base = "https://www.googleapis.com/drive/v3";
  if ((await readDrivePermissionId(reader, token)) !== accountId) return deny();
  const path = `${base}/files/${sourceId}`;
  const meta = async () => {
    const row = await get(
      `${path}?supportsAllDrives=true&fields=id,name,mimeType,parents,trashed,modifiedTime,version`,
    );
    if (
      !object(row) ||
      row.id !== sourceId ||
      row.mimeType !== docMime ||
      row.trashed !== false ||
      typeof row.name !== "string" ||
      !row.name.trim() ||
      enc.encode(row.name).length > 2048 ||
      !row.name.isWellFormed() ||
      !Array.isArray(row.parents) ||
      row.parents.length !== 1 ||
      !folders.includes(row.parents[0]) ||
      typeof row.modifiedTime !== "string" ||
      !row.modifiedTime ||
      row.modifiedTime.length > 128 ||
      typeof row.version !== "string" ||
      !/^\d{1,20}$/.test(row.version)
    )
      return deny();
    const title = row.name;
    if (excluded.some((s) => title.toLowerCase().includes(s.toLowerCase()))) return deny();
    return {
      title,
      sourceRevision: row.modifiedTime,
      driveVersion: row.version,
      folderId: String(row.parents[0]),
    };
  };
  const first = await meta();
  const doc = await get(
    `https://docs.googleapis.com/v1/documents/${sourceId}?includeTabsContent=true&fields=documentId,title,tabs(tabProperties(tabId),childTabs(tabProperties(tabId)))`,
  );
  if (
    !object(doc) ||
    doc.documentId !== sourceId ||
    doc.title !== first.title ||
    !Array.isArray(doc.tabs) ||
    doc.tabs.length !== 1 ||
    !object(doc.tabs[0]) ||
    !object(doc.tabs[0].tabProperties) ||
    typeof doc.tabs[0].tabProperties.tabId !== "string" ||
    !/^[A-Za-z0-9_.-]{1,200}$/.test(doc.tabs[0].tabProperties.tabId) ||
    (doc.tabs[0].childTabs !== undefined && (!Array.isArray(doc.tabs[0].childTabs) || doc.tabs[0].childTabs.length))
  )
    return deny();
  const body = await read(reader, `${path}/export?mimeType=text%2Fmarkdown`, token, 8192);
  if (!body.trim() || JSON.stringify(await meta()) !== JSON.stringify(first)) return deny();
  return { ...first, body };
}
