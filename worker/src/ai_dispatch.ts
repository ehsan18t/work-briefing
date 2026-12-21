// Internal, not a route. All inputs come from Worker control storage, never a runner or browser.
// Dispatch confirmation alone grants neither an AI lease nor release attestation.
import type { Db } from "./db.ts";

const API = "https://api.github.com/repos/";
export const HOSTED_WORKFLOW = ".github/workflows/hosted-ai.yml";
const MS = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const repoSlug = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/u;
const tagSlug = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const safeId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export type DispatchRelease = Readonly<{
  repo: string;
  repositoryId: string;
  tag: string;
  releaseId: string;
  commitSha: string;
  releaseDigest: string;
}>;
type Result = "not_confirmed" | "confirmed";
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const restId = (v: string) => typeof v === "string" && /^[1-9][0-9]{0,15}$/u.test(v) && safeId(Number(v));

export function validHostedRelease(release: DispatchRelease) {
  const { repo, repositoryId, tag, releaseId, commitSha, releaseDigest } = release;
  return (
    [repo, tag, commitSha, releaseDigest].every((x) => typeof x === "string") &&
    repoSlug.test(repo) &&
    restId(repositoryId) &&
    restId(releaseId) &&
    tagSlug.test(tag) &&
    tag !== "HEAD" &&
    !tag.includes("..") &&
    !tag.endsWith(".lock") &&
    !tag.endsWith(".") &&
    sha.test(commitSha) &&
    digest.test(releaseDigest)
  );
}

// Decode only a small, successful response from exactly the requested endpoint. No remote error body is surfaced.
export async function githubResponse(
  fetcher: Fetcher,
  url: string,
  headers: HeadersInit,
  body?: string,
): Promise<Record<string, unknown> | null> {
  const res = await fetcher(url, {
    method: body === undefined ? "GET" : "POST",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
    ...(body === undefined ? { cache: "no-store" } : { body }),
  });
  if (res.status !== 200 || res.redirected || (res.url && res.url !== url) || !res.body) return null;
  // No cached control evidence. An intermediary that reports serving an aged
  // response cannot establish a current run, job or check.
  const age = res.headers.get("Age");
  if (body === undefined && age !== null && age !== "0") return null;
  const reader = res.body.getReader(),
    decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let size = 0,
    text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > 64 * 1024) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    const o: unknown = JSON.parse(text + decoder.decode());
    return obj(o) ? o : null;
  } finally {
    reader.releaseLock();
  }
}

function sameRepo(o: unknown, r: DispatchRelease) {
  return (
    obj(o) &&
    safeId(o.id) &&
    String(o.id) === r.repositoryId &&
    typeof o.full_name === "string" &&
    o.full_name.toLowerCase() === r.repo.toLowerCase()
  );
}

const grant = `SELECT g.dispatch_generation,
  json_array(g.workspace_id,g.owner_id,g.authorization_generation,g.dispatch_generation,g.mode,g.settings_revision,
     g.expires_ms,g.max_attempts,g.max_tokens,g.selection_json) AS snapshot FROM ai_runtime_grants g
  JOIN ai_runtime_workspaces w ON (w.workspace_id,w.owner_id,w.authorization_generation)=(g.workspace_id,g.owner_id,g.authorization_generation)
  WHERE g.run_id=? AND w.enabled=1 AND g.revoked=0 AND g.mode IN ('transcripts_only','full')
    AND g.expires_ms>${MS} AND g.bound_github_run_id IS NULL AND g.lease_generation=0
    AND NOT EXISTS(SELECT 1 FROM ai_runtime_dispatches d WHERE d.run_id=g.run_id)
    AND json_extract(g.selection_json,'$.job.event')='workflow_dispatch'
    AND json_extract(g.selection_json,'$.job.repositoryId')=?
    AND json_extract(g.selection_json,'$.job.ref')=?
    AND json_extract(g.selection_json,'$.job.workflowRef')=?
    AND json_extract(g.selection_json,'$.job.workflowSha')=?
    AND json_extract(g.selection_json,'$.job.releaseDigest')=?`;

/** Single launch at most per app run. A branch preflight cannot pin the code actually dispatched.
 * Require a Worker-registered published immutable GitHub release and exact lightweight tag-to-commit
 * reference, and pass its fully qualified tag ref to GitHub without retrying a failed ref spelling.
 * GitHub says a published immutable release tag cannot be moved or reused even after deletion:
 * https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases
 * Uses 2026-03-10 per https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event .
 * No automatic retry, search for likely runs, fallback, lease, credential issuance, or workflow activation here. */
export async function dispatchHostedAi(
  control: Pick<Db, "tx">,
  run: string,
  approved: DispatchRelease,
  token: string,
  fetcher: Fetcher,
): Promise<Result> {
  try {
    const r = Object.freeze({ ...approved });
    if (
      typeof run !== "string" ||
      !uuid.test(run) ||
      !validHostedRelease(r) ||
      typeof token !== "string" ||
      !/^[A-Za-z0-9._-]{1,1024}$/u.test(token)
    )
      return "not_confirmed";
    const ref = `refs/tags/${r.tag}`,
      args = [run, r.repositoryId, ref, `${r.repo}/${HOSTED_WORKFLOW}@${ref}`, r.commitSha, r.releaseDigest];
    const nonce = crypto.randomUUID();
    const [[intent] = [], [frozen] = []] = await control.tx([
      {
        sql: `INSERT INTO ai_runtime_dispatch_intents(run_id,dispatch_generation,nonce,repository_id,repo,tag,release_id,commit_sha,release_digest)
        SELECT ?,g.dispatch_generation,?,?,?,?,?,?,? FROM (${grant}) g
        WHERE NOT EXISTS(SELECT 1 FROM ai_runtime_dispatch_intents WHERE run_id=?)
        RETURNING dispatch_generation`,
        args: [run, nonce, r.repositoryId, r.repo, r.tag, r.releaseId, r.commitSha, r.releaseDigest, ...args, run],
      },
      { sql: `SELECT snapshot FROM (${grant})`, args },
    ]);
    const selection = frozen?.snapshot;
    if (!intent || typeof selection !== "string") return "not_confirmed";
    const generation = intent.dispatch_generation;
    if (!safeId(generation)) return "not_confirmed";
    const base = API + r.repo,
      headers = {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "work-briefing",
        "X-GitHub-Api-Version": "2026-03-10",
      };
    if (!sameRepo(await githubResponse(fetcher, base, headers), r)) return "not_confirmed";
    const release = await githubResponse(fetcher, `${base}/releases/tags/${encodeURIComponent(r.tag)}`, headers);
    if (
      !release ||
      !safeId(release.id) ||
      String(release.id) !== r.releaseId ||
      release.tag_name !== r.tag ||
      release.immutable !== true ||
      release.draft !== false ||
      typeof release.published_at !== "string" ||
      !Number.isFinite(Date.parse(release.published_at))
    )
      return "not_confirmed";
    const tag = await githubResponse(fetcher, `${base}/git/ref/tags/${encodeURIComponent(r.tag)}`, headers);
    if (tag?.ref !== ref || !obj(tag.object) || tag.object.type !== "commit" || tag.object.sha !== r.commitSha)
      return "not_confirmed";
    const guard = {
      sql: `EXISTS(SELECT 1 FROM (${grant}) g JOIN ai_runtime_dispatch_intents i ON i.run_id=?
      AND i.dispatch_generation=g.dispatch_generation AND i.nonce=? WHERE g.dispatch_generation=? AND g.snapshot=?)`,
      args: [...args, run, nonce, generation, selection],
    };
    await control.tx([], guard, "read");
    const receipt = await githubResponse(
      fetcher,
      `${base}/actions/workflows/hosted-ai.yml/dispatches`,
      headers,
      JSON.stringify({ ref, inputs: { run_id: run, hosted_ai_v1: "true" } }),
    );
    if (!receipt || !safeId(receipt.workflow_run_id)) return "not_confirmed";
    const id = String(receipt.workflow_run_id),
      runUrl = `${base}/actions/runs/${id}`,
      htmlUrl = `https://github.com/${r.repo}/actions/runs/${id}`;
    if (receipt.run_url !== runUrl || receipt.html_url !== htmlUrl) return "not_confirmed";
    const detail = await githubResponse(fetcher, runUrl, headers);
    if (
      !detail ||
      detail.id !== receipt.workflow_run_id ||
      detail.run_attempt !== 1 ||
      detail.event !== "workflow_dispatch" ||
      detail.head_sha !== r.commitSha ||
      detail.head_branch !== r.tag ||
      typeof detail.path !== "string" ||
      ![HOSTED_WORKFLOW, `${HOSTED_WORKFLOW}@${r.tag}`, `${HOSTED_WORKFLOW}@${ref}`].includes(detail.path) ||
      !sameRepo(detail.repository, r) ||
      !sameRepo(detail.head_repository, r)
    )
      return "not_confirmed";
    await control.tx(
      [
        {
          sql: `INSERT INTO ai_runtime_dispatches(run_id,repository_id,github_run_id,github_attempt,dispatch_generation)
      VALUES(?,?,?,1,?)`,
          args: [run, r.repositoryId, id, generation],
        },
      ],
      guard,
    );
    return "confirmed";
  } catch {
    return "not_confirmed"; // Includes lost DB acknowledgments: never infer or re-POST.
  }
}
