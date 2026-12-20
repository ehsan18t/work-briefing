import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aiGrants,
  type GrantControlFacts,
  type GrantLease,
  type GrantRecord,
  type GrantRoute,
  type VerifiedGrantJob,
} from "../src/ai_grants.ts";
import {
  type GuardedReceipts,
  RouteLedger,
  type RoutePolicy,
  type RouteStore,
  type RouteUnit,
  reconcileUnitReceipt,
  type SendOutcome,
  type SingleSend,
  sendUnitForValidation,
} from "../src/ai_route_policy.ts";

const start = 1000;
const future = 100_000_000;
const lease = { appRunId: "run1", claimGeneration: 1 };
const context = { kind: "mail", id: "ctx", revision: "r2", classes: ["mail"] };
const work: RouteUnit = {
  workspaceId: "w",
  stage: "evidence_review",
  unitId: "part1",
  primary: { kind: "note", id: "source", revision: "r1", classes: ["notes"] },
  context: [context],
};
function unit(id: string): RouteUnit {
  return { ...work, unitId: id, primary: { ...work.primary, id }, context: [] };
}
const success: SendOutcome<string> = { kind: "accepted", reply: "synthetic candidate" };
function route(id: string, provider: GrantRoute["provider"]): GrantRoute {
  return {
    connectionId: id,
    connectionRevision: 2,
    credentialRevision: 3,
    authorizationGeneration: 4,
    provider,
    protocol: "chat_completions",
    model: "synthetic-model",
    poolPolicyId: `pool-${id}`,
    dataPolicyId: `data-${id}`,
    budgetPolicyId: `budget-${id}`,
    maxSpendMicros: 5,
  };
}
function setup(routes = [route("A", "gemini"), route("B", "opencode_console")]) {
  const pinned = {
    issuer: "https://token.actions.githubusercontent.com",
    audience: "synthetic",
    repositoryId: "1",
    workflowRef: "exact-ref",
    workflowSha: "a".repeat(40),
    ref: "exact",
    event: "workflow_dispatch" as const,
    releaseDigest: `sha256:${"1".repeat(64)}`,
  };
  const dispatch = { githubRunId: "123", githubAttempt: 1 };
  const job: VerifiedGrantJob = { ...pinned, ...dispatch, expiresAt: future };
  const selection: GrantRecord["selection"] = {
    job: pinned,
    expiresAt: future,
    stages: [{ stage: "evidence_review", presetId: "selected", presetRevision: 7, routes: structuredClone(routes) }],
  };
  const policies = new Map<string, RoutePolicy>(
    routes.map((r) => [
      r.connectionId,
      {
        currentRoute: structuredClone(r),
        poolApproved: true,
        termsPermit: true,
        compatible: true,
        allowedClasses: ["notes", "mail"],
        billing: "known_nonbillable",
        paidEnabled: false,
        tokenBound: 4,
        contextLimit: 5,
        costMicros: null,
        budgetMicros: null,
      },
    ]),
  );
  const caps = { attempts: 8, tokens: 32, deadlineMs: future };
  const flags = {
    revoked: false,
    inputsCurrent: true,
    owner: "owner",
    now: start,
    receiptDown: false,
    staleReceiptReads: 0,
    writeError: false,
    loseAfterApply: false,
  };
  const events: string[] = [],
    calls: string[] = [],
    remote = new Map<string, string>();
  let ledger = new RouteLedger();
  const store: RouteStore = {
    async atomic(u, run, fn) {
      events.push("atomic");
      const fence = {
        ownerId: "owner",
        workspaceId: "w",
        appRunId: run,
        authorizationGeneration: 1,
        dispatchGeneration: 1,
      };
      const record: GrantRecord = {
        fence,
        selection,
        dispatch,
        claimed: { generation: 1, expiresAt: future },
        revoked: flags.revoked,
      };
      const facts: GrantControlFacts = {
        gate: "dispatched",
        fence: { ...fence, ownerId: flags.owner },
        selection: null,
        confirmedDispatch: { ...fence, ...dispatch },
        activeClaim: { ...fence, ...dispatch, generation: 1 },
        nextSend: null,
      };
      // Clone, then commit in full; no await or interleaved edits inside a transaction.
      const next = Object.assign(new RouteLedger(), structuredClone(ledger));
      const result = fn(next, {
        grant: record,
        facts,
        caps,
        inputsCurrent: flags.inputsCurrent && u.workspaceId === "w",
        policy: (id) => policies.get(id) ?? null,
      });
      ledger = next;
      return result;
    },
  };
  const remoteKey = (u: RouteUnit) => JSON.stringify([u.workspaceId, u.stage, u.unitId]);
  const receipts: GuardedReceipts & { commit(u: RouteUnit, id: string): Promise<void> } = {
    async read(u) {
      events.push("receipt");
      if (flags.receiptDown) throw Error();
      if (flags.staleReceiptReads > 0) {
        flags.staleReceiptReads--;
        return null; // simulate a null snapshot taken before another isolate reconciled the receipt
      }
      return remote.get(remoteKey(u)) ?? null;
    },
    async commit(u, id) {
      events.push("checkpoint");
      if (flags.writeError) throw Error();
      remote.set(remoteKey(u), id);
      if (flags.loseAfterApply) throw Error();
    },
  };
  const verified = new WeakMap<object, VerifiedGrantJob>();
  const grants = aiGrants(
    { transaction: async () => assert.fail("reservation must not use a separate grant transaction") },
    { verify: async (e) => (typeof e === "object" && e !== null ? (verified.get(e) ?? null) : null) },
    () => flags.now,
  );
  const prepare = async (
    send: SingleSend<string> = async () => success,
    u: RouteUnit | null = work,
    g: GrantLease | null = lease,
    j: VerifiedGrantJob | null = job,
  ) => {
    const evidence = {};
    if (j) verified.set(evidence, j);
    return sendUnitForValidation(
      store,
      receipts,
      () => flags.now,
      async (r, a) => {
        assert.equal(events.at(-1), "atomic");
        events.push("send");
        calls.push(r.connectionId);
        return send(r, a);
      },
      u,
      g,
      grants,
      evidence,
    );
  };
  // Offline fixture ONLY: simulates the separated Python guard/apply before the Worker reconciles.
  const run = async (
    send?: SingleSend<string>,
    u: RouteUnit | null = work,
    g: GrantLease | null = lease,
    j: VerifiedGrantJob | null = job,
  ) => {
    const result = await prepare(send, u, g, j);
    if (typeof result === "string") return result;
    if (!u || !g) return "held";
    try {
      await receipts.commit(u, result.attemptId);
    } catch {
      return "held";
    }
    return reconcileUnitReceipt(store, receipts, u, g.appRunId);
  };
  return {
    job,
    run,
    prepare,
    flags,
    caps,
    receiptKey: remoteKey,
    policies,
    events,
    remote,
    calls,
    ledger: () => ledger,
  };
}

test("frozen user order, including independently named duplicates and no Gemini default", async () => {
  const s = setup([route("third", "opencode_console"), route("one", "opencode_console"), route("two", "deepseek")]);
  assert.equal(await s.run(async (r) => (r.connectionId === "one" ? success : { kind: "safe_failure" })), "complete");
  assert.deepEqual(s.calls, ["third", "one"]);
  assert.deepEqual(s.events, [
    "receipt",
    "atomic",
    "send",
    "atomic",
    "atomic",
    "send",
    "atomic",
    "checkpoint",
    "receipt",
    "atomic",
  ]);
  assert.equal(s.ledger().attempts.size, 2);
  assert.equal(new Set(s.ledger().attempts.keys()).size, 2);
});
test("no work, source-only, no job, no eligible stage are non-sending", async () => {
  const s = setup();
  assert.equal(await s.run(undefined, null), "pending");
  assert.equal(await s.run(undefined, work, null), "pending");
  assert.equal(await s.run(undefined, work, lease, null), "pending");
  assert.equal(await s.run(undefined, { ...work, stage: "transcript_extraction" }), "pending");
  assert.deepEqual(s.calls, []);
});
test("scope, authorization, compatibility, size, billing and pinned revision fail closed", async () => {
  const cases: Partial<RoutePolicy>[] = [
    { allowedClasses: ["notes"] },
    { poolApproved: false },
    { termsPermit: false },
    { compatible: false },
    { contextLimit: 3 },
    { tokenBound: NaN },
    { billing: "unknown", paidEnabled: true },
    { billing: "paid", costMicros: 1, budgetMicros: 10 },
    { billing: "paid", paidEnabled: true, costMicros: null, budgetMicros: 10 },
    { billing: "paid", paidEnabled: true, costMicros: 2, budgetMicros: 1 },
    { billing: "paid", paidEnabled: true, costMicros: 6, budgetMicros: 10 },
    { currentRoute: { ...route("A", "gemini"), credentialRevision: 4 } },
    { currentRoute: { ...route("A", "gemini"), dataPolicyId: "changed" } },
  ];
  for (const c of cases) {
    const s = setup();
    const p = s.policies.get("A");
    assert.ok(p);
    Object.assign(p, c);
    assert.equal(await s.run(), "complete");
    assert.deepEqual(s.calls, ["B"]);
  }
  for (const data of [{ context: [{ ...context, classes: [] }] }, { workspaceId: "wrong" }]) {
    const s = setup();
    assert.equal(await s.run(undefined, { ...work, ...data }), "pending");
    assert.deepEqual(s.calls, []);
  }
});
test("known-safe Gemini 503 persists cooldown across grants; provider guidance can lengthen it", async () => {
  for (const ms of [1500, 1_800_000]) {
    const s = setup();
    assert.equal(
      await s.run(async (r) => (r.connectionId === "A" ? { kind: "unavailable", retryAfterMs: ms } : success)),
      "complete",
    );
    assert.equal(s.ledger().coolUntil.get("A"), start + Math.max(900_000, ms));
    assert.equal(s.ledger().grantAttempts.get("run1"), 2);
    assert.equal(await s.run(undefined, unit("next"), { ...lease, appRunId: "run2" }), "complete");
    s.flags.now = start + Math.max(900_000, ms);
    assert.equal(await s.run(undefined, unit("later")), "complete");
    assert.deepEqual(s.calls, ["A", "B", "B", "A"]);
  }
});
test("quota and invalid credential remain distinct from temporary availability", async () => {
  for (const result of [{ kind: "quota" } as const, { kind: "invalid_key" } as const]) {
    const s = setup();
    await s.run(async (r) => (r.connectionId === "A" ? result : success));
    assert.equal(s.ledger().coolUntil.size, 0);
    assert.equal(s.ledger().invalidCredentials.size, result.kind === "invalid_key" ? 1 : 0);
    assert.equal(s.ledger().quotaUntil.size, result.kind === "quota" ? 1 : 0);
    await s.run(undefined, unit("next"));
    assert.deepEqual(s.calls, ["A", "B", "B"]);
  }
});
test("per-grant attempt, token and absolute time ceilings are shared by distinct work", async () => {
  for (const cap of [{ tokens: 4 }, { attempts: 1 }]) {
    const s = setup();
    Object.assign(s.caps, cap);
    const results = await Promise.all([s.run(undefined, unit("u")), s.run(undefined, unit("v"))]);
    assert.deepEqual(results.sort(), ["complete", "pending"]);
    assert.deepEqual(s.calls, ["A"]);
  }
  const t = setup();
  t.caps.deadlineMs = start + 1;
  assert.equal(
    await t.run(async () => {
      t.flags.now++;
      return { kind: "safe_failure" };
    }),
    "pending",
  );
  assert.deepEqual(t.calls, ["A"]);
});
test("paid caps are bounded across grants; only proven unsent refunds upper bounds and keeps immutable ID", async () => {
  const s = setup([route("A", "deepseek"), route("B", "deepseek")]);
  for (const p of s.policies.values())
    Object.assign(p, { billing: "paid", paidEnabled: true, costMicros: 4, budgetMicros: 5 });
  assert.equal(await s.run(async (r) => (r.connectionId === "A" ? { kind: "not_sent" } : success)), "complete");
  assert.equal(s.ledger().grantAttempts.get("run1"), 1);
  assert.equal(s.ledger().grantTokens.get("run1"), 4);
  assert.equal(s.ledger().budgetReserved.get("budget-A"), 0);
  assert.equal(s.ledger().budgetReserved.get("budget-B"), 4);
  assert.deepEqual([...s.ledger().status.values()], ["not_sent", "checkpointed"]);
  assert.equal(s.ledger().attempts.size, 2);
  assert.equal(await s.run(undefined, unit("second"), { ...lease, appRunId: "run2" }), "complete");
  assert.equal(await s.run(undefined, unit("third"), { ...lease, appRunId: "run3" }), "pending");
});
test("uncertain delivery and policy refusals block every route, new grants, and overlapping source revisions", async () => {
  for (const mode of ["uncertain", "blocked", "throw"] as const) {
    const s = setup();
    const next = { ...lease, appRunId: "new" };
    assert.equal(
      await s.run(async () => {
        if (mode === "throw") throw Error("synthetic local failure");
        return { kind: mode };
      }),
      "held",
    );
    assert.equal(await s.run(undefined, work, next), "held");
    assert.equal(await s.run(undefined, { ...unit("rebatch"), context: [work.primary] }, next), "held");
    assert.equal(await s.run(undefined, { ...unit("another"), primary: work.primary }, next), "held");
    assert.equal(await s.run(undefined, { ...unit("shared-context"), context: [context] }, next), "complete");
    assert.equal(await s.run(undefined, unit("unrelated"), next), "complete");
    assert.deepEqual(s.calls, ["A", "A", "A"]);
  }
});
test("concurrent worker sees durable reservation before send outcome, even on a new grant", async () => {
  const s = setup();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let entered!: () => void;
  const began = new Promise<void>((r) => {
    entered = r;
  });
  const one = s.run(async () => {
    entered();
    await gate;
    return success;
  });
  await began;
  assert.equal(await s.run(undefined, work, { ...lease, appRunId: "retry" }), "held");
  release();
  assert.equal(await one, "complete");
  assert.deepEqual(s.calls, ["A"]);
});
test("accepted then runner loss never replays; remote receipt recovery completes only exact attempt", async () => {
  for (const afterApply of [false, true]) {
    const s = setup();
    s.flags.writeError = !afterApply;
    s.flags.loseAfterApply = afterApply;
    assert.equal(await s.run(), "held");
    assert.equal(await s.run(undefined, work, { ...lease, appRunId: "resume" }), afterApply ? "complete" : "held");
    assert.deepEqual(s.calls, ["A"]);
    if (afterApply) {
      s.remote.clear();
      assert.equal(await s.run(), "held");
      assert.deepEqual(s.calls, ["A"]);
    }
  }
  const s = setup();
  s.remote.set(s.receiptKey(work), "unrecognized");
  assert.equal(await s.run(), "held");
  s.remote.clear();
  s.flags.receiptDown = true;
  assert.equal(await s.run(), "held");
  assert.deepEqual(s.calls, []);
});
test("live fence, input revision and grant rechecked on every fallback; never revoked or foreign job", async () => {
  for (const change of ["revoked", "inputsCurrent", "owner", "expired", "wrongJob"] as const) {
    const s = setup();
    let calls = 0;
    const result = await s.run(
      async () => {
        calls++;
        if (change === "revoked") s.flags.revoked = true;
        if (change === "inputsCurrent") s.flags.inputsCurrent = false;
        if (change === "owner") s.flags.owner = "other";
        if (change === "expired") s.flags.now = future;
        return { kind: "safe_failure" };
      },
      work,
      lease,
      change === "wrongJob" ? { ...s.job, githubAttempt: 2 } : s.job,
    );
    assert.equal(result, "pending");
    assert.equal(calls, change === "wrongJob" ? 0 : 1);
  }
});

test("Worker returns ephemeral reply only; lost or unvalidated reply blocks resume until durable apply", async () => {
  const s = setup();
  const result = await s.prepare();
  assert.equal(typeof result, "object");
  if (typeof result === "string") assert.fail("no reply");
  assert.equal(result.state, "needs_validation");
  assert.equal(result.reply, "synthetic candidate");
  assert.equal(s.remote.size, 0);
  assert.equal(s.ledger().completed.size, 0);
  assert.equal(await s.run(undefined, work, { ...lease, appRunId: "resume" }), "held");
  assert.deepEqual(s.calls, ["A"]);
  s.remote.set(s.receiptKey(work), result.attemptId);
  assert.equal(await s.run(), "complete");
  assert.deepEqual(s.calls, ["A"]);
});

test("paid, definitively rejected sends hold unless the adapter proves uncharged", async () => {
  const failures = ["unavailable", "safe_failure", "quota", "invalid_key"] as const;
  const cases = [undefined, "possibly_charged", "charged", "not_charged"] as const;
  for (const kind of failures)
    for (const billing of cases) {
      const s = setup();
      const paid = s.policies.get("A");
      assert.ok(paid);
      Object.assign(paid, { billing: "paid", paidEnabled: true, costMicros: 4, budgetMicros: 5 });
      const noCharge = billing === "not_charged";
      const failure = billing === undefined ? { kind } : { kind, billing };
      assert.equal(
        await s.run(async (r) => (r.connectionId === "A" ? failure : success)),
        noCharge ? "complete" : "held",
      );
      assert.deepEqual(s.calls, noCharge ? ["A", "B"] : ["A"]);
      const [first] = s.ledger().attempts.keys();
      assert.ok(first);
      assert.equal(s.ledger().status.get(first), kind);
      assert.equal(s.ledger().failureBilling.get(first), billing ?? "possibly_charged");
      assert.equal(s.ledger().grantAttempts.get("run1"), noCharge ? 2 : 1);
      assert.equal(s.ledger().budgetReserved.get("budget-A"), 4);
      assert.equal(s.ledger().coolUntil.get("A"), kind === "unavailable" ? start + 900_000 : undefined);
      assert.equal(await s.run(undefined, work, { ...lease, appRunId: "fresh" }), noCharge ? "complete" : "held");
      assert.deepEqual(s.calls, noCharge ? ["A", "B"] : ["A"]);
    }
  const s = setup(); // contradictory provider evidence overrides even an approved nonbillable route.
  assert.equal(await s.run(async () => ({ kind: "unavailable", billing: "charged" })), "held");
  assert.deepEqual(s.calls, ["A"]);
});

test("an old null receipt snapshot is reread once if the durable tombstone already committed", async () => {
  const s = setup();
  assert.equal(await s.run(), "complete");
  const remoteKey = s.receiptKey(work);
  for (const receipt of [s.remote.get(remoteKey), "conflict", undefined]) {
    if (receipt) s.remote.set(remoteKey, receipt);
    else s.remote.delete(remoteKey);
    s.flags.staleReceiptReads = 1;
    s.events.length = 0;
    assert.equal(await s.prepare(), receipt && receipt !== "conflict" ? "complete" : "held");
    assert.equal(s.events.filter((e) => e === "receipt").length, 2);
    assert.deepEqual(s.calls, ["A"]);
  }
});
