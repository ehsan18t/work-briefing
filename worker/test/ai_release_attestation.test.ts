import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hostedReleaseAttestor } from "../src/ai_release_attestation.ts";
import { sha256 } from "../src/crypto.ts";

const id = { repositoryId: "10", githubRunId: "41", githubAttempt: 1 },
  sha = "a".repeat(40),
  repo = "demo/test",
  tag = "r1",
  ref = "refs/tags/r1";
const wf = ".github/workflows/hosted-ai.yml",
  manifest = "release/hosted-ai.sha256",
  base = "https://api.github.com/repos/demo/test";
const get = (p: string) => readFileSync(p, "utf8");
async function fixture() {
  const lock = get(manifest),
    workflow = get(wf);
  const release = {
    repo,
    tag,
    repositoryId: "10",
    releaseId: "20",
    commitSha: sha,
    releaseDigest: `sha256:${await sha256(lock)}`,
  };
  const c = {
    ...id,
    release,
    githubOwnerId: "30",
    approvalGeneration: 2,
    subject: `repo:${repo}:ref:${ref}`,
    origin: "https://fixture.invalid",
    approvedUntil: 60000,
  };
  const repoInfo = () => ({ id: 10, full_name: repo, owner: { id: 30 } }),
    runPath = "/actions/runs/41",
    jobsPath = `${runPath}/attempts/1/jobs?per_page=2`,
    ck = "/check-runs/5";
  const run = {
    id: 41,
    run_attempt: 1,
    event: "workflow_dispatch",
    head_sha: sha,
    head_branch: tag,
    status: "in_progress",
    path: wf,
    repository: repoInfo(),
    head_repository: repoInfo(),
    check_suite_id: 9,
  };
  const job = {
    run_id: 41,
    head_sha: sha,
    run_url: base + runPath,
    name: "hosted-transcript-v1",
    status: "in_progress",
    labels: ["ubuntu-24.04"],
    steps: [
      { name: "Checkout frozen release", status: "completed", conclusion: "success" },
      { name: "Verify release files", status: "completed", conclusion: "success" },
      { name: "Run isolated collector", status: "in_progress" },
    ],
    check_run_url: base + ck,
  };
  const attemptJobs = { total_count: 1, jobs: [job] };
  const check = {
    id: 5,
    name: "hosted-transcript-v1",
    head_sha: sha,
    status: "in_progress",
    check_suite: { id: 9 },
    app: { slug: "github-actions" },
  };
  const source = (path: string, body: string) => ({ type: "file", path, encoding: "base64", content: btoa(body) });
  const workflowFile = source(wf, workflow);
  const statuses: Record<string, unknown> = {
    [runPath]: run,
    [jobsPath]: attemptJobs,
    [ck]: check,
    [`/contents/${manifest}?ref=${sha}`]: source(manifest, lock),
    [`/contents/${wf}?ref=${sha}`]: workflowFile,
  };
  const seen: string[] = [];
  const age: Record<string, string> = {};
  const state: { reads: number; revoke?: (candidate: typeof c) => void } = { reads: 0 };
  const attest = hostedReleaseAttestor(
    async () => {
      if (++state.reads === 2) state.revoke?.(c);
      return c;
    },
    async () => "fake",
    async (url, init) => {
      assert.ok(url.startsWith(`${base}/`));
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.cache, "no-store");
      const path = url.slice(base.length);
      seen.push(path);
      const cacheAge = age[path];
      return Response.json(statuses[path] ?? null, { headers: cacheAge === undefined ? {} : { Age: cacheAge } });
    },
    () => 1000,
  );
  return { attest, seen, c, run, attemptJobs, job, check, workflowFile, age, state, runPath, jobsPath, ck };
}
test("derives check ID only from GitHub job bound to verified immutable release/actual step", async () => {
  const f = await fixture(),
    a = await f.attest(id);
  assert.equal(a?.checkRunId, "5");
  assert.equal(a?.expiresAt, 16000);
  assert.equal(a?.workflowRef, `${repo}/${wf}@${ref}`);
  assert.equal(f.seen.length, 5);
  assert.equal(f.state.reads, 2);
});
test("accepts only the exact configured subject with independently corroborated immutable numeric identities", async () => {
  const modern = "repo:demo@30/test@10:ref:refs/tags/r1";
  const f = await fixture();
  f.c.subject = modern;
  assert.equal((await f.attest(id))?.subject, modern);
  for (const bad of [
    "repo:demo@31/test@10:ref:refs/tags/r1",
    "repo:demo@30/test@11:ref:refs/tags/r1",
    "repo:demo@30/test@10:ref:refs/heads/r1",
  ]) {
    const h = await fixture();
    h.c.subject = bad;
    assert.equal(await h.attest(id), null);
    assert.equal(h.seen.length, 0);
  }
  const transferred = await fixture();
  transferred.c.subject = modern;
  transferred.run.head_repository.owner.id = 31;
  assert.equal(await transferred.attest(id), null);
  const legacy = await fixture();
  legacy.run.repository.owner.id = 31;
  assert.equal(await legacy.attest(id), null);
});
test("rejects aged or malformed evidence and trust changes while attesting", async () => {
  for (const endpoint of ["runPath", "jobsPath", "ck"] as const) {
    for (const age of ["1", "0, 300", "-1"]) {
      const f = await fixture();
      f.age[f[endpoint]] = age;
      assert.equal(await f.attest(id), null);
    }
  }
  const fresh = await fixture();
  fresh.age[fresh.ck] = "0";
  assert.equal((await fresh.attest(id))?.checkRunId, "5");
  const rotated = await fixture();
  rotated.state.revoke = (c) => {
    c.subject = "repo:demo@30/test@10:ref:refs/tags/r1";
  };
  assert.equal(await rotated.attest(id), null);
  const revoked = await fixture();
  revoked.state.revoke = (c) => {
    c.approvedUntil = 1000;
  };
  assert.equal(await revoked.attest(id), null);
  const reinstated = await fixture();
  reinstated.state.revoke = (c) => {
    c.approvalGeneration++;
  };
  assert.equal(await reinstated.attest(id), null);
});
test("stale/swapped jobs, repo/run/suite, checked release bytes or unexpected control context cannot attest", async () => {
  const changes = [
    (f: F) => {
      const step = f.job.steps[1];
      assert.ok(step);
      step.conclusion = "failure";
    },
    (f: F) => {
      f.attemptJobs.total_count = 2;
    },
    (f: F) => {
      f.job.check_run_url = "https://other.invalid/check-runs/5";
    },
    (f: F) => {
      f.job.labels = ["self-hosted"];
    },
    (f: F) => {
      f.check.app.slug = "other";
    },
    (f: F) => {
      f.check.check_suite.id = 8;
    },
    (f: F) => {
      f.run.repository.id = 99;
    },
    (f: F) => {
      f.run.path = ".github/workflows/refresh.yml";
    },
    (f: F) => {
      f.run.run_attempt = 2;
    },
    (f: F) => {
      f.workflowFile.content = btoa("changed");
    },
    (f: F) => {
      f.c.release.releaseDigest = `sha256:${"0".repeat(64)}`;
    },
    (f: F) => {
      f.c.subject = "other";
    },
    (f: F) => {
      f.c.approvedUntil = 1000;
    },
  ];
  for (const mutate of changes) {
    const f = await fixture();
    mutate(f);
    assert.equal(await f.attest(id), null);
  }
});
type F = Awaited<ReturnType<typeof fixture>>;
