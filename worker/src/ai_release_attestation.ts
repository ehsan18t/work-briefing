import { type DispatchRelease, githubResponse, HOSTED_WORKFLOW, validHostedRelease } from "./ai_dispatch.ts";
import type { GithubReleaseAttestation } from "./ai_oidc.ts";
import { sha256 } from "./crypto.ts";

const JOB = "hosted-transcript-v1";
const EPOCH = 15_000;
const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
type Identity = { repositoryId: string; githubRunId: string; githubAttempt: number };
type Candidate = Readonly<
  Identity & {
    release: DispatchRelease;
    approvedUntil: number;
    approvalGeneration: number;
    origin: string;
    // Independent GitHub account/org ID; never an application workspace owner or a JWT claim.
    githubOwnerId: string;
    subject: string;
  }
>;
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const safeId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const eqId = (v: unknown, s: string) => safeId(v) && String(v) === s;
const numericId = (v: string) => typeof v === "string" && /^[1-9][0-9]{0,15}$/u.test(v) && safeId(Number(v));

function sameCandidate(c: Candidate, n: Candidate | null) {
  return (
    !!n &&
    c.repositoryId === n.repositoryId &&
    c.githubRunId === n.githubRunId &&
    c.githubAttempt === n.githubAttempt &&
    c.approvedUntil === n.approvedUntil &&
    c.approvalGeneration === n.approvalGeneration &&
    c.origin === n.origin &&
    c.githubOwnerId === n.githubOwnerId &&
    c.subject === n.subject &&
    c.release.repo === n.release.repo &&
    c.release.repositoryId === n.release.repositoryId &&
    c.release.tag === n.release.tag &&
    c.release.releaseId === n.release.releaseId &&
    c.release.commitSha === n.release.commitSha &&
    c.release.releaseDigest === n.release.releaseDigest
  );
}
function source(o: Record<string, unknown> | null, path: string) {
  if (o?.type !== "file" || o.path !== path || o.encoding !== "base64" || typeof o.content !== "string") return null;
  const s = o.content.replace(/\n/g, "");
  if (!s.length || s.length > 32_768 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(s)) return null;
  return dec.decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
}

/** `load` must join an active Worker-owned grant + confirmed dispatch with its current operator-approved
 * immutable release, audited file lock, canonical deployment origin, exact OIDC subject and numeric GitHub
 * owner ID. The approval generation is monotonic and never reused, even when a registration's content
 * is restored. Read the live control record on every invocation, including the post-REST recheck; no
 * cached approval or input from a bearer/job. A result is identity only, not a lease. */
export function hostedReleaseAttestor(
  load: (d: Readonly<Identity>) => Promise<Candidate | null>,
  tokenFor: (c: Readonly<Candidate>) => Promise<string | null>,
  fetcher: Fetcher,
  now: () => number,
) {
  return async (d: Readonly<Identity>): Promise<GithubReleaseAttestation | null> => {
    try {
      const start = now();
      if (!safeId(start) || d.githubAttempt !== 1 || !numericId(d.githubRunId)) return null;
      const record = await load(d);
      const c = record && Object.freeze({ ...record, release: Object.freeze({ ...record.release }) });
      if (
        !c ||
        c.githubRunId !== d.githubRunId ||
        c.githubAttempt !== 1 ||
        c.repositoryId !== d.repositoryId ||
        !numericId(c.githubOwnerId) ||
        !safeId(c.approvalGeneration) ||
        !safeId(c.approvedUntil) ||
        c.approvedUntil <= start ||
        !validHostedRelease(c.release) ||
        c.release.repositoryId !== d.repositoryId ||
        !(new URL(c.origin).origin === c.origin && c.origin.startsWith("https://"))
      )
        return null;
      const r = c.release,
        ref = `refs/tags/${r.tag}`,
        wfRef = `${r.repo}/${HOSTED_WORKFLOW}@${ref}`;
      const [ownerName, repoName] = r.repo.split("/");
      // Support either documented template only when the operator has pinned its exact value.
      // Never switch templates after seeing a job token or a failed check.
      if (
        c.subject !== `repo:${r.repo}:ref:${ref}` &&
        c.subject !== `repo:${ownerName}@${c.githubOwnerId}/${repoName}@${d.repositoryId}:ref:${ref}`
      )
        return null;
      const credential = await tokenFor(c);
      if (typeof credential !== "string" || !/^[A-Za-z0-9._-]{1,1024}$/u.test(credential)) return null;
      const base = `https://api.github.com/repos/${r.repo}`;
      const read = (path: string) =>
        githubResponse(fetcher, base + path, {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${credential}`,
          "User-Agent": "work-briefing",
          "X-GitHub-Api-Version": "2026-03-10",
        });
      const [run, jobs, lockFile, wfFile] = await Promise.all([
        read(`/actions/runs/${d.githubRunId}`),
        read(`/actions/runs/${d.githubRunId}/attempts/1/jobs?per_page=2`),
        read(`/contents/release/hosted-ai.sha256?ref=${r.commitSha}`),
        read(`/contents/${HOSTED_WORKFLOW}?ref=${r.commitSha}`),
      ]);
      const matchRepo = (a: unknown) =>
        obj(a) &&
        eqId(a.id, d.repositoryId) &&
        obj(a.owner) &&
        eqId(a.owner.id, c.githubOwnerId) &&
        typeof a.full_name === "string" &&
        a.full_name.toLowerCase() === r.repo.toLowerCase();
      if (
        !run ||
        !eqId(run.id, d.githubRunId) ||
        run.run_attempt !== 1 ||
        run.event !== "workflow_dispatch" ||
        run.head_sha !== r.commitSha ||
        run.head_branch !== r.tag ||
        run.status !== "in_progress" ||
        typeof run.path !== "string" ||
        ![HOSTED_WORKFLOW, `${HOSTED_WORKFLOW}@${ref}`, `${HOSTED_WORKFLOW}@${r.tag}`].includes(run.path) ||
        !matchRepo(run.repository) ||
        !matchRepo(run.head_repository) ||
        !safeId(run.check_suite_id)
      )
        return null;
      if (jobs?.total_count !== 1 || !Array.isArray(jobs.jobs) || jobs.jobs.length !== 1) return null;
      const j = jobs.jobs[0];
      if (!obj(j) || !Array.isArray(j.steps)) return null;
      const steps = j.steps;
      if (
        !obj(j) ||
        !eqId(j.run_id, d.githubRunId) ||
        j.head_sha !== r.commitSha ||
        j.run_url !== `${base}/actions/runs/${d.githubRunId}` ||
        j.name !== JOB ||
        j.status !== "in_progress" ||
        !Array.isArray(j.labels) ||
        j.labels.length !== 1 ||
        j.labels[0] !== "ubuntu-24.04" ||
        !["Checkout frozen release", "Verify release files"].every((n) =>
          steps.some((s: unknown) => obj(s) && s.name === n && s.status === "completed" && s.conclusion === "success"),
        ) ||
        !steps.some((s: unknown) => obj(s) && s.name === "Run isolated collector" && s.status === "in_progress") ||
        typeof j.check_run_url !== "string" ||
        !j.check_run_url.startsWith(`${base}/check-runs/`)
      )
        return null;
      const checkId = j.check_run_url.slice(`${base}/check-runs/`.length);
      if (!numericId(checkId)) return null;
      const lock = source(lockFile, "release/hosted-ai.sha256"),
        workflow = source(wfFile, HOSTED_WORKFLOW);
      if (!lock || !workflow || `sha256:${await sha256(lock)}` !== r.releaseDigest) return null;
      const expectedLine = `${await sha256(workflow)}  ${HOSTED_WORKFLOW}`;
      if (!lock.split("\n").includes(expectedLine)) return null;
      const check = await read(`/check-runs/${checkId}`);
      if (
        !check ||
        !eqId(check.id, checkId) ||
        check.name !== JOB ||
        check.head_sha !== r.commitSha ||
        check.status !== "in_progress" ||
        !obj(check.check_suite) ||
        check.check_suite.id !== run.check_suite_id ||
        !obj(check.app) ||
        check.app.slug !== "github-actions"
      )
        return null;
      if (!sameCandidate(c, await load(d))) return null;
      const end = now(),
        expiry = Math.min(c.approvedUntil, start + EPOCH);
      if (!safeId(end) || end < start || end >= expiry) return null;
      return {
        ...d,
        audience: `${c.origin}/ai/runner`,
        subject: c.subject,
        ref,
        workflowRef: wfRef,
        workflowSha: r.commitSha,
        commitSha: r.commitSha,
        checkRunId: checkId,
        releaseDigest: r.releaseDigest,
        expiresAt: expiry,
      };
    } catch {
      return null;
    }
  };
}
