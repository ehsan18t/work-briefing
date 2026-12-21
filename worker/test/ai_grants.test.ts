import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aiGrants,
  type GrantControlFacts,
  type GrantControlStore,
  type GrantRecord,
  type GrantReservationProof,
  type GrantRoute,
  type VerifiedGrantJob,
} from "../src/ai_grants.ts";

const denied = { ok: false, reason: "denied" };
function fixture() {
  const run = "opaque-run",
    proof = Symbol("fixture evidence"),
    first: GrantRoute = {
      connectionId: "c1",
      connectionRevision: 3,
      credentialRevision: 2,
      authorizationGeneration: 1,
      provider: "deepseek",
      model: "model",
      protocol: "chat_completions",
      poolPolicyId: "pool/2",
      dataPolicyId: "policy/3",
      budgetPolicyId: "budget/1",
      maxSpendMicros: 90,
    };
  const second = { ...first, connectionId: "c2", poolPolicyId: "pool-other/1" };
  let now = 1_000_000,
    record: GrantRecord | null = null,
    visible = true,
    verifierThrows = false;
  const job: VerifiedGrantJob = {
    issuer: "https://token.actions.githubusercontent.com",
    audience: "fixture-worker",
    repositoryId: "123",
    workflowRef: "owner/repo/.github/workflows/refresh.yml@refs/heads/main",
    workflowSha: "a".repeat(40),
    ref: "refs/heads/main",
    event: "workflow_dispatch",
    releaseDigest: `sha256:${"b".repeat(64)}`,
    githubRunId: "333",
    githubAttempt: 1,
    expiresAt: now + 600_000,
  };
  const fence = {
    appRunId: run,
    workspaceId: "opaque-workspace",
    ownerId: "owner",
    authorizationGeneration: 4,
    dispatchGeneration: 2,
  };
  const stage = "task_note_extraction" as const;
  const selection = {
    expiresAt: now + 500_000,
    job: { ...job },
    stages: [{ stage, presetId: "work", presetRevision: 6, routes: [{ ...first }, { ...second }] }],
  };
  const facts: GrantControlFacts = {
    fence: { ...fence },
    gate: "pre_dispatch",
    selection,
    confirmedDispatch: null,
    activeClaim: null,
    nextSend: null,
  };
  // Synchronous callback and commit emulate one serializable transaction in this offline fixture.
  const store: GrantControlStore = {
    async transaction(key, update) {
      const exists = key === run,
        change = update(exists && visible ? facts : null, exists ? record : null);
      if (change.save) {
        assert.equal(exists, true);
        record = change.save;
      }
      return change.value;
    },
  };
  const grants = aiGrants(
    store,
    {
      async verify(evidence) {
        if (verifierThrows) throw Error("fixture");
        return evidence === proof ? job : null;
      },
    },
    () => now,
  );
  function confirm() {
    facts.gate = "dispatched";
    const dispatch = { ...fence, githubRunId: "333", githubAttempt: 1 };
    facts.confirmedDispatch = { ...dispatch };
    facts.activeClaim = { ...dispatch, generation: 7 };
    facts.nextSend = { stage, position: 0, route: { ...first } };
  }
  async function bound() {
    assert.equal((await grants.freeze(run)).ok, true);
    confirm();
    assert.equal((await grants.bind(run)).ok, true);
  }
  async function claimed() {
    await bound();
    const res = await grants.claim(run, proof);
    assert.equal(res.ok, true);
    if (!res.ok) throw Error("unreachable");
    return res.value;
  }
  return {
    run,
    proof,
    job,
    facts,
    first,
    second,
    store,
    selection,
    grants,
    bound,
    claimed,
    confirm,
    record: () => record,
    hide: () => (visible = false),
    tick: (ms: number) => (now += ms),
    breakVerifier: () => (verifierThrows = true),
  };
}
test("freeze pins explicit preset and route order with no extra fields or credential material", async () => {
  const f = fixture();
  Object.assign(f.selection.stages[0]?.routes[0] ?? {}, { key: "fixture marker" });
  const lease = await f.claimed();
  f.selection.stages[0]?.routes.reverse();
  assert.deepEqual(lease, { appRunId: f.run, claimGeneration: 7 });
  let check = await f.grants.beforeSend(lease, f.proof);
  assert.ok(check.ok);
  assert.deepEqual(check.value.route, f.first);
  assert.equal(check.value.presetRevision, 6);
  assert.equal(check.value.position, 0);
  check.value.route.model = "modified return";
  f.facts.nextSend = { stage: "task_note_extraction", position: 1, route: f.first };
  assert.deepEqual(await f.grants.beforeSend(lease, f.proof), denied);
  f.facts.nextSend = { stage: "task_note_extraction", position: 1, route: f.second };
  check = await f.grants.beforeSend(lease, f.proof);
  assert.ok(check.ok);
  assert.deepEqual(check.value.route, f.second);
  assert.equal(JSON.stringify(f.record()).includes("fixture marker"), false);
});

test("final reservation requires evidence retained by this grant service and rechecks current state", async () => {
  const f = fixture(),
    lease = await f.claimed(),
    g = fixture();
  const proof = await f.grants.prepareReservation(f.proof);
  const foreignProof = await g.grants.prepareReservation(g.proof);
  assert.ok(proof);
  assert.ok(foreignProof);
  assert.equal(await f.grants.prepareReservation(f.job), null);
  const tryReservation = (p: GrantReservationProof) =>
    f.store.transaction(lease.appRunId, (facts, record) => ({
      value: f.grants.checkForReservation(facts, record, lease, p),
    }));
  assert.deepEqual(await tryReservation(f.job as unknown as GrantReservationProof), denied);
  assert.deepEqual(await tryReservation(structuredClone(proof)), denied);
  assert.deepEqual(await tryReservation(foreignProof), denied);
  assert.ok((await tryReservation(proof)).ok);
  // Changes to the verifier's original object cannot alter the retained snapshot.
  f.job.releaseDigest = "different";
  assert.ok((await tryReservation(proof)).ok);
  assert.deepEqual(await f.grants.beforeSend(lease, f.proof), denied);
  await f.grants.revoke(f.run);
  assert.deepEqual(await tryReservation(proof), denied);
});

test("prepared request evidence does not keep a current lease alive past the proof deadline", async () => {
  const f = fixture(),
    lease = await f.claimed();
  f.job.expiresAt = 1_000_010;
  const proof = await f.grants.prepareReservation(f.proof);
  assert.ok(proof);
  const tryReservation = () =>
    f.store.transaction(lease.appRunId, (facts, record) => ({
      value: f.grants.checkForReservation(facts, record, lease, proof),
    }));
  assert.ok((await tryReservation()).ok);
  f.job.expiresAt = 1_000_100;
  f.tick(10);
  assert.deepEqual(await tryReservation(), denied);
  assert.ok((await f.grants.beforeSend(lease, f.proof)).ok);
});
test("no inherited AI on a direct run, source-only/backstop, unauthorized selection, or missing dispatch identity", async () => {
  const f = fixture();
  assert.deepEqual(await f.grants.claim("", f.proof), denied);
  assert.deepEqual(await f.grants.claim("some-job", f.proof), denied);
  assert.deepEqual(await f.grants.claim(f.run, f.proof), denied);
  f.facts.selection = null;
  assert.deepEqual(await f.grants.freeze(f.run), denied);
  f.facts.selection = f.selection;
  assert.ok((await f.grants.freeze(f.run)).ok);
  f.facts.gate = "dispatched";
  assert.deepEqual(await f.grants.bind(f.run), denied);
  assert.deepEqual(await f.grants.claim(f.run, f.proof), { ok: false, reason: "awaiting_binding" });
  f.confirm();
  if (f.facts.confirmedDispatch) f.facts.confirmedDispatch.githubRunId = "";
  assert.deepEqual(await f.grants.bind(f.run), denied);
  f.confirm();
  assert.ok((await f.grants.bind(f.run)).ok);
  assert.ok((await f.grants.bind(f.run)).ok);
  if (f.facts.confirmedDispatch) f.facts.confirmedDispatch.githubRunId = "999";
  assert.deepEqual(await f.grants.bind(f.run), denied);
  assert.deepEqual(await f.grants.claim(f.run, f.proof), denied);
});
test("verified repository, event, workflow, release, issuer, audience and GitHub run/attempt must all match", async () => {
  const f = fixture();
  await f.bound();
  const mismatches: Record<string, unknown> = {
    issuer: "other",
    audience: "other",
    repositoryId: "789",
    workflowRef: "other.yml",
    workflowSha: "c".repeat(40),
    event: "schedule",
    ref: "refs/heads/other",
    releaseDigest: `sha256:${"0".repeat(64)}`,
    githubRunId: "999",
    githubAttempt: 2,
    expiresAt: 1,
  };
  for (const [key, value] of Object.entries(mismatches)) {
    const old = Reflect.get(f.job, key);
    Reflect.set(f.job, key, value);
    assert.deepEqual(await f.grants.claim(f.run, f.proof), denied, key);
    Reflect.set(f.job, key, old);
  }
  assert.deepEqual(await f.grants.claim(f.run, { ...f.job, verified: true }), denied);
  f.breakVerifier();
  assert.deepEqual(await f.grants.claim(f.run, f.proof), denied);
});
test("one successful concurrent claim, even if the workspace reports another generation", async () => {
  const f = fixture();
  await f.bound();
  const results = await Promise.all([f.grants.claim(f.run, f.proof), f.grants.claim(f.run, f.proof)]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => !r.ok).length, 1);
  if (f.facts.activeClaim) f.facts.activeClaim.generation++;
  assert.deepEqual(await f.grants.beforeSend({ appRunId: f.run, claimGeneration: 7 }, f.proof), denied);
  assert.deepEqual(await f.grants.claim(f.run, f.proof), denied);
});
test("before every send rechecks proof, owner/workspace, app claim, live fences and current route policy", async () => {
  const updates: Record<string, (f: ReturnType<typeof fixture>) => void> = {
    owner: (f) => {
      f.facts.fence.ownerId = "other";
    },
    workspace: (f) => {
      f.facts.fence.workspaceId = "other";
    },
    shadow: (f) => f.hide(),
    cancel: (f) => {
      f.facts.gate = "denied";
    },
    withdraw: (f) => {
      f.facts.fence.authorizationGeneration++;
    },
    reconnect: (f) => {
      f.facts.fence.dispatchGeneration++;
    },
    receipt: (f) => {
      f.facts.confirmedDispatch = null;
    },
    activeClaim: (f) => {
      f.facts.activeClaim = null;
    },
    foreignReceipt: (f) => {
      if (f.facts.confirmedDispatch) f.facts.confirmedDispatch.workspaceId = "other";
    },
    foreignClaim: (f) => {
      if (f.facts.activeClaim) f.facts.activeClaim.appRunId = "other";
    },
    newAttempt: (f) => {
      f.job.githubAttempt++;
    },
    disabled: (f) => {
      f.facts.nextSend = null;
    },
    changedStage: (f) => {
      if (f.facts.nextSend) f.facts.nextSend.stage = "evidence_review";
    },
    outOfOrder: (f) => {
      if (f.facts.nextSend) f.facts.nextSend.position++;
    },
    keyRotation: (f) => {
      if (f.facts.nextSend) f.facts.nextSend.route.credentialRevision++;
    },
    dataScope: (f) => {
      if (f.facts.nextSend) f.facts.nextSend.route.dataPolicyId = "policy/4";
    },
    pool: (f) => {
      if (f.facts.nextSend) f.facts.nextSend.route.poolPolicyId = "pool/8";
    },
    budget: (f) => {
      if (f.facts.nextSend) f.facts.nextSend.route.maxSpendMicros++;
    },
  };
  for (const [name, update] of Object.entries(updates)) {
    const f = fixture(),
      lease = await f.claimed();
    assert.deepEqual(await f.grants.beforeSend(lease, { verified: true }), denied);
    assert.deepEqual(await f.grants.beforeSend({ ...lease, claimGeneration: 0 }, f.proof), denied);
    update(f);
    assert.deepEqual(await f.grants.beforeSend(lease, f.proof), denied, name);
  }
});
test("grant, original proof and short lease deadlines are hard fences, including at equality", async () => {
  for (const cutoff of ["selection", "proof", "lease"]) {
    const f = fixture();
    if (cutoff === "selection") f.selection.expiresAt = 1_000_010;
    if (cutoff === "proof") f.job.expiresAt = 1_000_010;
    const lease = await f.claimed();
    f.job.expiresAt += 900_000;
    const duration = cutoff === "lease" ? 300_000 : 10;
    f.tick(duration - 1);
    assert.ok((await f.grants.beforeSend(lease, f.proof)).ok);
    f.tick(1);
    assert.deepEqual(await f.grants.beforeSend(lease, f.proof), denied);
  }
});
test("revocation commits a permanent fence even when the workspace is absent", async () => {
  const f = fixture(),
    lease = await f.claimed();
  f.hide();
  assert.ok((await f.grants.revoke(f.run)).ok);
  assert.ok(f.record()?.revoked);
  assert.ok((await f.grants.revoke(f.run)).ok);
  assert.deepEqual(await f.grants.beforeSend(lease, f.proof), denied);
  const g = fixture();
  await g.grants.freeze(g.run);
  assert.ok((await g.grants.revoke(g.run)).ok);
  g.confirm();
  assert.deepEqual(await g.grants.bind(g.run), denied);
  assert.deepEqual(await g.grants.freeze(g.run), denied);
});
test("freeze refuses duplicate IDs, absent policy, negative/unbounded budget, non-immutable release and unsupported protocol", async () => {
  const changes = [
    (f: ReturnType<typeof fixture>) => {
      f.selection.stages[0]?.routes.push(f.first);
    },
    (f: ReturnType<typeof fixture>) => {
      f.selection.stages.length = 0;
    },
    (f: ReturnType<typeof fixture>) => {
      f.selection.job.releaseDigest = "latest";
    },
    (f: ReturnType<typeof fixture>) => {
      f.selection.job.workflowSha = "main";
    },
    (f: ReturnType<typeof fixture>) => {
      Object.assign(f.selection.stages[0]?.routes[0] ?? {}, { poolPolicyId: "" });
    },
    (f: ReturnType<typeof fixture>) => {
      Object.assign(f.selection.stages[0]?.routes[0] ?? {}, { protocol: "responses" });
    },
    (f: ReturnType<typeof fixture>) => {
      Object.assign(f.selection.stages[0]?.routes[0] ?? {}, { maxSpendMicros: Infinity });
    },
    (f: ReturnType<typeof fixture>) => {
      Object.assign(f.selection.stages[0]?.routes[0] ?? {}, { maxSpendMicros: -1 });
    },
  ];
  for (const change of changes) {
    const f = fixture();
    change(f);
    assert.deepEqual(await f.grants.freeze(f.run), denied);
    assert.equal(f.record(), null);
  }
});
