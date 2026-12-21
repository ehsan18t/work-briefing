import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { type DispatchRelease, dispatchHostedAi } from "../src/ai_dispatch.ts";
import { migrations } from "../src/migrations.gen.ts";
import { workspace } from "./money_fixture.ts";

const run = "8a4f5f47-2367-4f36-96d7-4f2fe3f6c4ed",
  secondRun = "5fd1a2d7-34f7-42d0-a12c-9bc163e166a7";
const release = Object.freeze({
  repo: "fixture/repo",
  tag: "wb-ai-v1.0.0",
  releaseId: "29",
  repositoryId: "11",
  commitSha: "a".repeat(40),
  releaseDigest: `sha256:${"b".repeat(64)}`,
});
const base = "https://api.github.com/repos/fixture/repo",
  workflow = ".github/workflows/hosted-ai.yml";
const ref = `refs/tags/${release.tag}`,
  releaseUrl = `${base}/releases/tags/${release.tag}`,
  tagUrl = `${base}/git/ref/tags/${release.tag}`,
  postUrl = `${base}/actions/workflows/hosted-ai.yml/dispatches`;
const repo = { id: 11, full_name: "fixture/repo" };
const published = {
  id: 29,
  tag_name: release.tag,
  immutable: true,
  draft: false,
  published_at: "2026-12-18T12:00:00Z",
};
const tag = { ref, object: { type: "commit", sha: release.commitSha } };
const selection = JSON.stringify({
  job: {
    event: "workflow_dispatch",
    repositoryId: "11",
    ref,
    workflowRef: `fixture/repo/${workflow}@${ref}`,
    workflowSha: release.commitSha,
    releaseDigest: release.releaseDigest,
  },
});
const detail = {
  id: 81,
  run_attempt: 1,
  event: "workflow_dispatch",
  head_sha: release.commitSha,
  head_branch: release.tag,
  path: `${workflow}@${release.tag}`,
  repository: repo,
  head_repository: repo,
};
const runUrl = `${base}/actions/runs/81`;
const receipt = { workflow_run_id: 81, run_url: runUrl, html_url: "https://github.com/fixture/repo/actions/runs/81" };
const json = (x: unknown) => new Response(JSON.stringify(x), { headers: { "Content-Type": "application/json" } });
function fixture(t: TestContext) {
  const { sql, db } = workspace();
  t.after(() => sql.close());
  t.mock.method(globalThis, "fetch", () => assert.fail("no live network"));
  sql.exec("PRAGMA foreign_keys=ON");
  for (const m of migrations.control) for (const s of m.statements) sql.exec(s);
  sql.exec(`INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('owner','fixture@invalid','db','unused','now');
    INSERT INTO ai_runtime_workspaces VALUES('w','owner',1,3)`);
  function createRun(id: string) {
    sql
      .prepare(`INSERT INTO ai_runtime_grants(run_id,workspace_id,owner_id,authorization_generation,dispatch_generation,selection_json,
      expires_ms,mode,settings_revision,max_attempts,max_tokens) VALUES(?,'w','owner',3,2,?,4500000000000,'full',1,8,200)`)
      .run(id, selection);
  }
  createRun(run);
  const calls: { url: string; init: RequestInit }[] = [];
  const responses = new Map<string, () => Response>([
    [base, () => json(repo)],
    [releaseUrl, () => json(published)],
    [tagUrl, () => json(tag)],
    [postUrl, () => json(receipt)],
    [runUrl, () => json(detail)],
  ]);
  const fetcher = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const make = responses.get(url);
    assert.ok(make, "unexpected URL");
    return make();
  };
  const dispatch = (r = release as DispatchRelease, id = run) => dispatchHostedAi(db, id, r, "fixture_token", fetcher);
  const confirmed = () =>
    sql
      .prepare("SELECT * FROM ai_runtime_dispatches ORDER BY run_id")
      .all()
      .map((x) => ({ ...x }));
  return { sql, db, calls, responses, dispatch, confirmed, createRun, fetcher };
}
test("exact POST receipt and pinned run detail bind once without granting a claim", async (t) => {
  const f = fixture(t);
  const decisions = await Promise.all([f.dispatch(), f.dispatch()]);
  assert.deepEqual(decisions.sort(), ["confirmed", "not_confirmed"]);
  assert.deepEqual(
    f.calls.map((c) => [c.url, c.init.method]),
    [
      [base, "GET"],
      [releaseUrl, "GET"],
      [tagUrl, "GET"],
      [postUrl, "POST"],
      [runUrl, "GET"],
    ],
  );
  for (const c of f.calls) {
    assert.equal(c.init.redirect, "error");
    assert.ok(c.init.signal);
    const h = new Headers(c.init.headers);
    assert.equal(h.get("X-GitHub-Api-Version"), "2026-03-10");
    assert.equal(h.get("Authorization"), "Bearer fixture_token");
  }
  assert.deepEqual(JSON.parse(String(f.calls.find((c) => c.init.method === "POST")?.init.body)), {
    ref,
    inputs: { run_id: run, hosted_ai_v1: "true" },
  });
  assert.deepEqual(f.confirmed(), [
    {
      run_id: run,
      repository_id: "11",
      github_run_id: "81",
      github_attempt: 1,
      dispatch_generation: 2,
      claim_generation: 0,
      claim_expires_ms: 0,
    },
  ]);
  assert.equal(await f.dispatch(), "not_confirmed");
  assert.equal(f.calls.length, 5);
  f.createRun(secondRun);
  assert.equal(await f.dispatch(release, secondRun), "not_confirmed");
  assert.equal(f.confirmed().length, 1, "one GitHub run cannot serve two app runs");
});
test("absent, revoked, expired or mismatched frozen grant cannot even contact GitHub", async (t) => {
  for (const [name, change] of Object.entries({
    missing: "DELETE FROM ai_runtime_grants",
    disabled: "UPDATE ai_runtime_workspaces SET enabled=0",
    stale: "UPDATE ai_runtime_workspaces SET authorization_generation=4",
    revoked: "UPDATE ai_runtime_grants SET revoked=1",
    expired: "UPDATE ai_runtime_grants SET expires_ms=1",
    syncOnly: "UPDATE ai_runtime_grants SET mode='sources_only'",
    wrongWorkflow: "UPDATE ai_runtime_grants SET selection_json='{}'",
    alreadyBound:
      "UPDATE ai_runtime_grants SET bound_github_run_id='42',bound_github_attempt=1,bound_repository_id='11'",
  }))
    await t.test(name, async (st) => {
      const f = fixture(st);
      f.sql.exec(change);
      assert.equal(await f.dispatch(), "not_confirmed");
      assert.equal(f.calls.length, 0);
    });
});
test("registration constraints and release pin cannot be supplied as arbitrary destinations or refs", async (t) => {
  const f = fixture(t);
  for (const bad of [
    { repo: "x/../foo" },
    { tag: "refs/tags/ok" },
    { tag: "-main" },
    { tag: "x/../main" },
    { tag: "another-tag" },
    { releaseId: "00" },
    { commitSha: "c".repeat(40) },
    { releaseDigest: `sha256:${"d".repeat(64)}` },
    { repositoryId: "011" },
    { repositoryId: "9007199254740993" },
  ])
    assert.equal(await f.dispatch({ ...release, ...bad }), "not_confirmed");
  assert.equal(f.calls.length, 0);
});
test("mutable, unpublished, wrong release, moved or deleted tag never leads to POST", async (t) => {
  const variants: [string, string, () => Response][] = [
    ["wrong repo ID", base, () => json({ ...repo, id: 12 })],
    ["mutable release", releaseUrl, () => json({ ...published, immutable: false })],
    ["missing immutability guarantee", releaseUrl, () => json({ ...published, immutable: undefined })],
    ["release ID mismatch", releaseUrl, () => json({ ...published, id: 31 })],
    ["release tag mismatch", releaseUrl, () => json({ ...published, tag_name: "next" })],
    ["draft release", releaseUrl, () => json({ ...published, draft: true })],
    ["unpublished", releaseUrl, () => json({ ...published, published_at: null })],
    ["release gone", releaseUrl, () => new Response(null, { status: 404 })],
    ["tag gone", tagUrl, () => new Response(null, { status: 404 })],
    ["moved tag", tagUrl, () => json({ ...tag, object: { ...tag.object, sha: "c".repeat(40) } })],
    ["tag object unable to confirm commit", tagUrl, () => json({ ...tag, object: { ...tag.object, type: "tag" } })],
    ["head instead of tag", tagUrl, () => json({ ...tag, ref: `refs/heads/${release.tag}` })],
  ];
  for (const [name, url, make] of variants)
    await t.test(name, async (st) => {
      const f = fixture(st);
      f.responses.set(url, make);
      assert.equal(await f.dispatch(), "not_confirmed");
      assert.equal(
        f.calls.some((x) => x.init.method === "POST"),
        false,
      );
    });
});
test("a same-named branch advancing at POST cannot change the fully qualified tag ref", async (t) => {
  const f = fixture(t);
  let branchSha = release.commitSha;
  f.responses.set(postUrl, () => {
    branchSha = "d".repeat(40);
    const posted = JSON.parse(String(f.calls.at(-1)?.init.body));
    assert.equal(posted.ref, ref);
    return json(receipt);
  });
  f.responses.set(runUrl, () =>
    json({ ...detail, head_sha: branchSha, path: `${workflow}@refs/heads/${release.tag}` }),
  );
  assert.equal(await f.dispatch(), "not_confirmed");
  assert.deepEqual(f.confirmed(), []);
  assert.equal(f.sql.prepare("SELECT tag, release_id FROM ai_runtime_dispatch_intents").get()?.tag, release.tag);
  const count = f.calls.length;
  assert.equal(await f.dispatch(), "not_confirmed");
  assert.equal(f.calls.length, count);
});
test("uncertain POST and inconsistent run evidence stay unbound across retries", async (t) => {
  const cases: [string, string, () => Response][] = [
    ["204", postUrl, () => new Response(null, { status: 204 })],
    ["422", postUrl, () => new Response(null, { status: 422 })],
    ["redirect", postUrl, () => new Response(null, { status: 307, headers: { location: "https://invalid.test/" } })],
    [
      "connection lost",
      postUrl,
      () => {
        throw new Error("lost");
      },
    ],
    ["oversized", postUrl, () => new Response("x".repeat(65537))],
    ["bad id", postUrl, () => json({ ...receipt, workflow_run_id: "81" })],
    ["wrong run URL", postUrl, () => json({ ...receipt, run_url: `${runUrl}1` })],
    ["wrong site URL", postUrl, () => json({ ...receipt, html_url: runUrl })],
    [
      "lost detail",
      runUrl,
      () => {
        throw new Error("lost");
      },
    ],
    ...Object.entries({
      attempt: { run_attempt: 2 },
      repo: { repository: { ...repo, id: 12 } },
      fork: { head_repository: { ...repo, id: 12 } },
      path: { path: ".github/workflows/else.yml" },
      sha: { head_sha: "0".repeat(40) },
      branch: { head_branch: "else" },
      id: { id: 82 },
      event: { event: "schedule" },
    }).map(([k, v]): [string, string, () => Response] => [k, runUrl, () => json({ ...detail, ...v })]),
  ];
  for (const [name, url, make] of cases)
    await t.test(name, async (st) => {
      const f = fixture(st);
      f.responses.set(url, make);
      assert.equal(await f.dispatch(), "not_confirmed");
      assert.deepEqual(f.confirmed(), []);
      const count = f.calls.length;
      assert.equal(await f.dispatch(), "not_confirmed");
      assert.equal(count, f.calls.length);
      assert.equal(f.calls.filter((x) => x.init.method === "POST").length, 1);
    });
});
test("revocation before POST, or during dispatch before recording the binding", async (t) => {
  for (const [url, posts] of [
    [tagUrl, 0],
    [runUrl, 1],
  ] as const)
    await t.test(url, async (st) => {
      const f = fixture(st);
      const original = f.responses.get(url);
      assert.ok(original);
      f.responses.set(url, () => {
        f.sql.exec("UPDATE ai_runtime_grants SET revoked=1");
        return original();
      });
      assert.equal(await f.dispatch(), "not_confirmed");
      assert.deepEqual(f.confirmed(), []);
      assert.equal(f.calls.filter((c) => c.init.method === "POST").length, posts);
    });
});
test("lost DB replies never allow another launch, and only a committed confirmation survives", async (t) => {
  for (const lossAt of [1, 3])
    await t.test(String(lossAt), async (st) => {
      const f = fixture(st);
      let invocation = 0;
      const failAck = {
        tx: async (...args: Parameters<typeof f.db.tx>) => {
          const rows = await f.db.tx(...args);
          if (++invocation === lossAt) throw new Error("ack lost");
          return rows;
        },
      };
      assert.equal(await dispatchHostedAi(failAck, run, release, "token", f.fetcher), "not_confirmed");
      assert.equal(f.confirmed().length, lossAt === 1 ? 0 : 1);
      const count = f.calls.length;
      assert.equal(await f.dispatch(), "not_confirmed");
      assert.equal(f.calls.length, count);
    });
});
test("grant snapshot and original workspace authorization generation cannot be replaced while a POST is in flight", async (t) => {
  for (const change of [
    "UPDATE ai_runtime_workspaces SET authorization_generation=4; UPDATE ai_runtime_grants SET authorization_generation=4",
    "UPDATE ai_runtime_grants SET settings_revision=2",
    "UPDATE ai_runtime_grants SET selection_json=json_set(selection_json,'$.stages',json('[]'))",
  ])
    await t.test(change, async (st) => {
      const f = fixture(st);
      f.responses.set(runUrl, () => {
        f.sql.exec(change);
        return json(detail);
      });
      assert.equal(await f.dispatch(), "not_confirmed");
      assert.deepEqual(f.confirmed(), []);
      assert.equal(await f.dispatch(), "not_confirmed");
      assert.equal(f.calls.filter((c) => c.init.method === "POST").length, 1);
    });
});
