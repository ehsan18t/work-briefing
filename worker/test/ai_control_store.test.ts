import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  acknowledgeRuntimeReceipt,
  type RuntimeOutcome,
  recordRuntimeOutcome,
  reserveLocalRuntimeHold,
} from "../src/ai_attempt_settlement.ts";
import {
  type RuntimeAttemptFence,
  type RuntimeProjection,
  type RuntimeUnitKey,
  reserveRuntimeHold,
} from "../src/ai_control_store.ts";
import type { Db } from "../src/db.ts";
import { migrations } from "../src/migrations.gen.ts";
import { workspace } from "./money_fixture.ts";

const unit: RuntimeUnitKey = { workspaceId: "w", runId: "g", stage: "transcript_extraction", unitId: "u" };
const future = 4_000_000_000_000;
const permitFixture = (facts: RuntimeProjection) =>
  facts.ownerId === "alice" && facts.githubRunId === "gh:g" && facts.claimGeneration === 2 && facts.sources.length > 0
    ? { expiresAt: future }
    : null;
function fixture(t: TestContext) {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network traffic"));
  sql.exec("PRAGMA foreign_keys=ON");
  for (const m of migrations.control) for (const s of m.statements) sql.exec(s);
  sql.exec(`INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('alice','fixture@invalid','alice','unused','now');
    INSERT INTO ai_settings_versions VALUES('alice',8);
    INSERT INTO ai_connections VALUES('alice','c','local','deepseek','chat_completions','fixture',NULL,1,0,2,1,3);
    INSERT INTO ai_credentials VALUES('alice','c',1,1,'not-actual-credential-material');
    INSERT INTO ai_presets VALUES('alice','p','first',3,0);
    INSERT INTO ai_preset_routes VALUES('alice','p',0,'c');
    INSERT INTO ai_bindings VALUES('alice','interactive','transcript_extraction','p',1);
    INSERT INTO ai_runtime_workspaces VALUES('w','alice',1,10);
    INSERT INTO ai_runtime_approvals VALUES('alice','c','pool','data','budget',6,1,2,1,3,'known_nonbillable','["transcript","note"]');`);
  function grant(id: string) {
    sql
      .prepare(
        "INSERT INTO ai_runtime_grants VALUES(?, 'w', 'alice', 10,7,0,'{}',?,'full',8,2,25,0,0,'repository',?,1,2,?)",
      )
      .run(id, future, `gh:${id}`, future);
    sql.prepare("INSERT INTO ai_runtime_dispatches VALUES(?,'repository',?,1,7,2,?)").run(id, `gh:${id}`, future);
  }
  function addUnit(id: string, run = "g", sourceId = "s") {
    sql
      .prepare(`INSERT INTO ai_runtime_units VALUES('w',?,'transcript_extraction',?,'interactive','m',1,1,
      'p',3,0,'c',2,1,3,6,10,100,0)`)
      .run(run, id);
    addSource(id, sourceId, 1, run);
    return { ...unit, runId: run, unitId: id };
  }
  function addSource(id: string, sourceId: string, primary: 0 | 1, run = "g") {
    sql.prepare("INSERT OR IGNORE INTO ai_runtime_source_heads VALUES('w','row',?,'v1')").run(sourceId);
    sql
      .prepare(
        `INSERT INTO ai_runtime_unit_sources VALUES('w',?,'transcript_extraction',?,'row',?,'v1',?,'["transcript"]')`,
      )
      .run(run, id, sourceId, primary);
  }
  grant("g");
  addUnit("u");
  return {
    db,
    sql,
    grant,
    addUnit,
    addSource,
    count: (table: string) => Number(sql.prepare(`SELECT COUNT(*) n FROM ${table}`).get()?.n),
  };
}

test("no implicit grants or authorization from workspace mirror; schedule intent selection and coverage are independent", (t) => {
  const { sql, count } = fixture(t);
  sql.exec("INSERT INTO runs(id,trigger,state,created_at) VALUES('legacy','hourly','done','now')");
  assert.equal(sql.prepare("SELECT ai_mode FROM runs").get()?.ai_mode, "legacy");
  assert.throws(() => sql.exec("UPDATE runs SET ai_mode='anything'"));
  sql.exec(`INSERT INTO ai_schedule_intents(workspace_id,slot_key,run_id,time_zone) VALUES
    ('alice','morning/a','r1','UTC'),('alice','morning/b','r2','UTC');
    UPDATE ai_schedule_intents SET selected=1 WHERE slot_key='morning/a'`);
  assert.throws(() => sql.exec("UPDATE ai_schedule_intents SET selected=1 WHERE slot_key='morning/b'"));
  assert.throws(() => sql.exec("UPDATE ai_schedule_intents SET queued_at_ms=2 WHERE slot_key='morning/a'"));
  assert.throws(() =>
    sql.exec("UPDATE ai_schedule_intents SET queued_at_ms=2,covered_hour='h' WHERE slot_key='morning/a'"),
  );
  assert.equal(count("ai_runtime_attempts"), 0);
});

test("atomic per-grant reservation and source holds; rebatched primaries and held required context blocked across grants", async (t) => {
  const { sql, db, count, addUnit, addSource, grant } = fixture(t);
  addSource("u", "other-primary", 1);
  addSource("u", "shared-context", 0);
  const outcomes = await Promise.all([
    reserveRuntimeHold(db, unit, permitFixture),
    reserveRuntimeHold(db, unit, permitFixture),
  ]);
  assert.deepEqual(outcomes.map((r) => r.state).sort(), ["denied", "held"]);
  assert.equal(count("ai_runtime_attempts"), 1);
  assert.equal(count("ai_runtime_work_holds"), 1);
  assert.deepEqual(
    sql
      .prepare("SELECT source_id FROM ai_runtime_source_holds ORDER BY source_id")
      .all()
      .map((r) => r.source_id),
    ["other-primary", "s"],
  );
  assert.equal(sql.prepare("SELECT reserved_tokens FROM ai_runtime_grants").get()?.reserved_tokens, 10);
  grant("g2");
  const granted2 = () => ({ expiresAt: future });
  assert.equal((await reserveRuntimeHold(db, addUnit("different-id", "g2", "s"), granted2)).state, "denied");
  const v = addUnit("independent", "g2", "independent");
  addSource("independent", "s", 0, "g2");
  assert.equal((await reserveRuntimeHold(db, v, granted2)).state, "denied");
  const allowed = addUnit("another", "g2", "another");
  addSource("another", "shared-context", 0, "g2");
  assert.equal((await reserveRuntimeHold(db, allowed, granted2)).state, "held");
});

test("changing any governing fact during validation causes CAS to refuse and leaves counters untouched", async (t) => {
  for (const [i, change] of [
    "UPDATE ai_runtime_workspaces SET enabled=0",
    "UPDATE ai_runtime_workspaces SET authorization_generation=11",
    "UPDATE ai_runtime_grants SET revoked=1",
    "UPDATE ai_runtime_grants SET selection_json='{\"new\":1}'",
    "UPDATE ai_runtime_grants SET lease_generation=5",
    "UPDATE ai_runtime_grants SET lease_expires_ms=1",
    "UPDATE ai_runtime_dispatches SET github_run_id='other'",
    "UPDATE ai_runtime_dispatches SET claim_generation=3",
    "UPDATE ai_runtime_dispatches SET claim_expires_ms=1",
    "UPDATE ai_runtime_dispatches SET dispatch_generation=8",
    "UPDATE ai_settings_versions SET revision=9",
    "UPDATE ai_bindings SET revision=2",
    "UPDATE ai_presets SET revision=4",
    "UPDATE ai_connections SET credential_revision=2",
    "UPDATE ai_connections SET authorization_generation=4",
    "DELETE FROM ai_credentials",
    "UPDATE ai_runtime_approvals SET pool_policy_id='other'",
    "UPDATE ai_runtime_approvals SET billing='paid'",
    "UPDATE ai_runtime_units SET token_bound=9",
    "UPDATE ai_runtime_units SET revision=7",
    "UPDATE ai_runtime_source_heads SET revision='v2'",
    "UPDATE ai_runtime_unit_sources SET classes_json='[\"note\"]'",
    "UPDATE ai_runtime_grants SET max_attempts=1",
    "INSERT INTO ai_runtime_route_blocks VALUES('alice','c',4000000000000,0)",
    "INSERT INTO ai_runtime_route_blocks VALUES('alice','c',0,4000000000000)",
    "INSERT INTO ai_runtime_invalid_credentials VALUES('alice','c',1)",
  ].entries()) {
    await t.test(String(i), async (st) => {
      const { sql, db, count } = fixture(st);
      const result = await reserveRuntimeHold(db, unit, (p) => {
        assert.ok(permitFixture(p));
        sql.exec(change);
        return { expiresAt: future };
      });
      assert.equal(result.state, "denied", change);
      assert.equal(count("ai_runtime_work_holds"), 0);
      assert.equal(sql.prepare("SELECT used_attempts + reserved_tokens n FROM ai_runtime_grants").get()?.n, 0);
    });
  }
});

test("preflight and commit both deny invalid authority, expired evidence, paid/unknown, stale or disallowed sources, budget exhaustion", async (t) => {
  for (const update of [
    "UPDATE ai_runtime_units SET current=0",
    "UPDATE ai_runtime_grants SET mode='sources_only'",
    "UPDATE ai_runtime_grants SET max_attempts=0",
    "UPDATE ai_runtime_grants SET max_tokens=5",
    "UPDATE ai_runtime_approvals SET allowed_classes_json='[\"note\"]'",
    "UPDATE ai_runtime_approvals SET billing='unknown'",
    "UPDATE ai_runtime_unit_sources SET classes_json='[]'",
    "UPDATE ai_runtime_unit_sources SET is_primary=0",
    "DELETE FROM ai_runtime_source_heads",
    "DELETE FROM ai_runtime_dispatches",
  ]) {
    await t.test(update, async (st) => {
      const { db, sql } = fixture(st);
      sql.exec(update);
      assert.equal((await reserveRuntimeHold(db, unit, () => assert.fail("ineligible projection"))).state, "denied");
    });
  }
  const { db, sql, addUnit } = fixture(t);
  assert.equal((await reserveRuntimeHold(db, unit, () => null)).state, "denied");
  assert.equal((await reserveRuntimeHold(db, unit, () => ({ expiresAt: 1 }))).state, "denied");
  const u2 = addUnit("two", "g", "source-2");
  sql.exec("UPDATE ai_runtime_grants SET max_tokens=15");
  const outcomes = await Promise.all([unit, u2].map((u) => reserveRuntimeHold(db, u, permitFixture)));
  assert.deepEqual(outcomes.map((r) => r.state).sort(), ["denied", "held"]);
  assert.equal((await reserveRuntimeHold(db, u2, permitFixture)).state, "denied");
});

test("freshly prepared grants cannot reuse approvals after model/account/key changes", async (t) => {
  const { sql, db, grant, addUnit, count } = fixture(t);
  sql.exec(`UPDATE ai_connections SET revision=3,credential_revision=2,authorization_generation=4,model='alternate',account_id='alternate-pool';
    UPDATE ai_credentials SET credential_revision=2;
    UPDATE ai_settings_versions SET revision=9;`);
  grant("g2");
  const newUnit = addUnit("fresh", "g2");
  sql.exec(`UPDATE ai_runtime_grants SET settings_revision=9 WHERE run_id='g2';
    UPDATE ai_runtime_units SET connection_revision=3,credential_revision=2,connection_generation=4 WHERE run_id='g2';`);
  const freshlyVerified = (p: RuntimeProjection) => (p.githubRunId === "gh:g2" ? { expiresAt: future } : null);
  assert.equal(
    (await reserveRuntimeHold(db, newUnit, () => assert.fail("stale approval reached verifier"))).state,
    "denied",
  );
  assert.equal(count("ai_runtime_attempts"), 0);
  sql.exec(`UPDATE ai_runtime_approvals SET revision=7,connection_revision=3,credential_revision=2,connection_generation=4
    WHERE connection_id='c';`);
  assert.equal(
    (await reserveRuntimeHold(db, newUnit, freshlyVerified)).state,
    "denied",
    "prepared unit still references old approval",
  );
  sql.exec("UPDATE ai_runtime_units SET approval_revision=7 WHERE run_id='g2'");
  assert.equal((await reserveRuntimeHold(db, newUnit, freshlyVerified)).state, "held");
});

test("connection cooldown and quota survive key rotation while key rejection is credential-specific", async (t) => {
  const { sql, db, grant, addUnit } = fixture(t);
  sql.exec(`INSERT INTO ai_runtime_route_blocks VALUES('alice','c',${future},${future});
    INSERT INTO ai_runtime_invalid_credentials VALUES('alice','c',1);`);
  assert.equal((await reserveRuntimeHold(db, unit, permitFixture)).state, "denied");
  sql.exec(`UPDATE ai_connections SET revision=3,credential_revision=2,authorization_generation=4 WHERE id='c';
    UPDATE ai_credentials SET credential_revision=2 WHERE connection_id='c';
    UPDATE ai_settings_versions SET revision=9;
    UPDATE ai_runtime_approvals SET revision=7,connection_revision=3,credential_revision=2,connection_generation=4 WHERE connection_id='c';`);
  grant("rotated");
  const rotated = addUnit("rotated", "rotated", "rotated");
  sql.exec(`UPDATE ai_runtime_grants SET settings_revision=9 WHERE run_id='rotated';
    UPDATE ai_runtime_units SET connection_revision=3,credential_revision=2,connection_generation=4,approval_revision=7
    WHERE run_id='rotated';`);
  const permit = () => ({ expiresAt: future });
  assert.equal((await reserveRuntimeHold(db, rotated, permit)).state, "denied");

  grant("other");
  const other = addUnit("other", "other", "other");
  sql.exec(`INSERT INTO ai_connections VALUES('alice','other','other named route','deepseek','chat_completions','fixture',NULL,1,0,1,1,1);
    INSERT INTO ai_credentials VALUES('alice','other',1,1,'same fixture credential');
    INSERT INTO ai_runtime_approvals VALUES('alice','other','pool','data','budget',1,1,1,1,1,'known_nonbillable','["transcript"]');
    INSERT INTO ai_preset_routes VALUES('alice','p',1,'other');
    UPDATE ai_runtime_grants SET settings_revision=9 WHERE run_id='other';
    UPDATE ai_runtime_units SET position=1,connection_id='other',connection_revision=1,connection_generation=1,approval_revision=1
    WHERE run_id='other';`);
  assert.equal((await reserveRuntimeHold(db, other, permit)).state, "held");

  sql.exec("UPDATE ai_runtime_route_blocks SET cooldown_until_ms=1");
  assert.equal((await reserveRuntimeHold(db, rotated, permit)).state, "denied", "quota still active");
  sql.exec("UPDATE ai_runtime_route_blocks SET quota_until_ms=1");
  assert.equal((await reserveRuntimeHold(db, rotated, permit)).state, "held", "only old credential is invalid");
});

test("transport response lost after committed hold cannot release or permit replay; Worker surfaces indeterminate error", async (t) => {
  const { db, count, addUnit } = fixture(t);
  const lost: Pick<Db, "tx"> = {
    tx: async (stmts, guard, mode) => {
      const rows = await db.tx(stmts, guard, mode);
      if (mode !== "read") throw Error("lost commit reply");
      return rows;
    },
  };
  await assert.rejects(reserveRuntimeHold(lost, unit, permitFixture), /lost commit reply/);
  assert.equal((await reserveRuntimeHold(db, addUnit("rebatched"), permitFixture)).state, "denied");
  assert.equal(count("ai_runtime_attempts"), 1);
});

test("later statement failure rolls back attempt, holds and counters; dispatch identity cannot be assigned twice", async (t) => {
  const { db, sql, count, grant } = fixture(t);
  grant("second");
  assert.throws(() => sql.exec("UPDATE ai_runtime_dispatches SET github_run_id='gh:g' WHERE run_id='second'"));
  assert.throws(() =>
    sql.exec("UPDATE ai_runtime_dispatches SET github_run_id='gh:g',github_attempt=2 WHERE run_id='second'"),
  );
  sql.exec(
    "CREATE TRIGGER test_fault BEFORE UPDATE ON ai_runtime_grants BEGIN SELECT RAISE(ABORT,'injected fixture fault'); END;",
  );
  await assert.rejects(reserveRuntimeHold(db, unit, permitFixture), /injected fixture fault/);
  for (const tbl of ["ai_runtime_attempts", "ai_runtime_work_holds", "ai_runtime_source_holds"])
    assert.equal(count(tbl), 0);
  assert.equal(sql.prepare("SELECT used_attempts FROM ai_runtime_grants").get()?.used_attempts, 0);
});

test("only the fresh unsent holder can refund once, even on duplicate cancellation", async (t) => {
  const { db, sql, count, grant, addUnit } = fixture(t);
  const h = await reserveLocalRuntimeHold(db, unit, permitFixture);
  assert.equal(h.state, "held");
  if (h.state !== "held") return;
  const denied = await reserveLocalRuntimeHold(db, unit, permitFixture);
  assert.equal(denied.state, "denied");
  assert.deepEqual(await Promise.all([h.abandonBeforeInvocation(), h.abandonBeforeInvocation()]), ["next", "next"]);
  assert.equal(h.markInvoked(), null);
  assert.equal(count("ai_runtime_source_holds"), 0);
  assert.equal(sql.prepare("SELECT used_attempts+reserved_tokens n FROM ai_runtime_grants").get()?.n, 0);
  assert.equal(
    (await reserveLocalRuntimeHold(db, unit, permitFixture)).state,
    "denied",
    "cannot reuse consumed route position",
  );
  grant("g2");
  const h2 = await reserveLocalRuntimeHold(db, addUnit("u", "g2"), () => ({ expiresAt: future }));
  assert.equal(h2.state, "held");
  if (h2.state !== "held") return;
  const f = h2.markInvoked();
  assert.ok(f);
  assert.equal(h2.markInvoked(), null);
  assert.equal(await h2.abandonBeforeInvocation(), "conflict");
  assert.equal(await recordRuntimeOutcome(db, f, { kind: "not_sent" } as unknown as RuntimeOutcome), "held");
  assert.equal(count("ai_runtime_source_holds"), 1);
  assert.equal(
    sql.prepare("SELECT status FROM ai_runtime_attempts WHERE attempt_id=?").get(f.attemptId)?.status,
    "uncertain",
  );
});
test("conflicting concurrent terminal outcomes: one immutable settlement; uncertainty and blocked never release", async (t) => {
  for (const kind of ["blocked", "uncertain"] as const)
    await t.test(kind, async (st) => {
      const { db, count } = fixture(st);
      const r = await reserveRuntimeHold(db, unit, permitFixture);
      assert.equal(r.state, "held");
      if (r.state !== "held") return;
      const bad = { ...r.fence, manifestId: "different" };
      assert.equal(await recordRuntimeOutcome(db, bad, { kind }), "conflict");
      const outcomes = await Promise.all([
        recordRuntimeOutcome(db, r.fence, { kind }),
        recordRuntimeOutcome(db, r.fence, { kind: "quota", billing: "not_charged" }),
      ]);
      assert.deepEqual(outcomes, ["held", "conflict"]);
      assert.equal(await recordRuntimeOutcome(db, r.fence, { kind }), "held");
      assert.equal(count("ai_runtime_work_holds"), 1);
      assert.equal(count("ai_runtime_route_blocks"), 0);
    });
});
test("rejected attempts retain usage and use frozen identity even after revocation/rotation", async (t) => {
  for (const example of [
    { kind: "quota", billing: "not_charged", retryAfterMs: 5000 },
    { kind: "invalid_key", billing: "not_charged" },
    { kind: "unavailable", billing: "not_charged" },
    { kind: "safe_failure", billing: "possibly_charged" },
    { kind: "quota", billing: "charged" },
    { kind: "quota", billing: "possibly_charged", retryAfterMs: NaN },
    { kind: "safe_failure", billing: undefined },
  ] as const)
    await t.test(JSON.stringify(example), async (st) => {
      const { db, sql, count } = fixture(st);
      sql.exec("UPDATE ai_connections SET provider='gemini'");
      const r = await reserveRuntimeHold(db, unit, permitFixture);
      assert.equal(r.state, "held");
      if (r.state !== "held") return;
      sql.exec(
        "UPDATE ai_runtime_approvals SET active=0,billing='paid'; UPDATE ai_connections SET provider='deepseek',credential_revision=2; UPDATE ai_runtime_grants SET revoked=1",
      );
      const released = example.billing === "not_charged";
      const outcome = example as RuntimeOutcome;
      assert.equal(await recordRuntimeOutcome(db, r.fence, outcome), released ? "next" : "held");
      assert.equal(await recordRuntimeOutcome(db, r.fence, outcome), released ? "next" : "held");
      assert.equal(count("ai_runtime_work_holds"), released ? 0 : 1);
      assert.equal(sql.prepare("SELECT reserved_tokens FROM ai_runtime_grants").get()?.reserved_tokens, 10);
      assert.equal(sql.prepare("SELECT used_attempts FROM ai_runtime_grants").get()?.used_attempts, 1);
      if (example.kind === "quota") {
        const until = Number(sql.prepare("SELECT quota_until_ms n FROM ai_runtime_route_blocks").get()?.n);
        if (!("retryAfterMs" in example) || !Number.isFinite(example.retryAfterMs))
          assert.equal(until, Number.MAX_SAFE_INTEGER);
        else assert.ok(until > Date.now());
      }
      if (example.kind === "unavailable")
        assert.ok(
          Number(sql.prepare("SELECT cooldown_until_ms n FROM ai_runtime_route_blocks").get()?.n) > Date.now() + 890000,
        );
      if (example.kind === "invalid_key")
        assert.equal(sql.prepare("SELECT credential_revision n FROM ai_runtime_invalid_credentials").get()?.n, 1);
      assert.equal((await reserveRuntimeHold(db, unit, permitFixture)).state, "denied");
    });
});
test("accepted stays held until an independently matching receipt is confirmed; completion is idempotent and survives new grants", async (t) => {
  const { db, sql, addSource, grant, addUnit, count } = fixture(t);
  addSource("u", "s2", 1);
  const r = await reserveRuntimeHold(db, unit, permitFixture);
  assert.equal(r.state, "held");
  if (r.state !== "held") return;
  // Use a separate database and fixture-owned facts. Only the Worker-generated attempt ID
  // is carried into this independently written application receipt.
  const receipts = new DatabaseSync(":memory:");
  t.after(() => receipts.close());
  receipts.exec(`CREATE TABLE applied(
    workspaceId TEXT NOT NULL, attemptId TEXT NOT NULL, ownerId TEXT NOT NULL, runId TEXT NOT NULL,
    stage TEXT NOT NULL, unitId TEXT NOT NULL, manifestId TEXT NOT NULL,
    dispatchGeneration INTEGER NOT NULL, claimGeneration INTEGER NOT NULL,
    PRIMARY KEY(workspaceId,attemptId))`);
  const insert = receipts.prepare(`INSERT INTO applied VALUES
    ('w',?,'alice','g','transcript_extraction','u','m',7,2)`);
  const readApplied = async (workspaceId: string, attemptId: string) =>
    (receipts.prepare("SELECT * FROM applied WHERE workspaceId=? AND attemptId=?").get(workspaceId, attemptId) as
      | RuntimeAttemptFence
      | undefined) ?? null;
  insert.run(r.attemptId);
  assert.equal(await acknowledgeRuntimeReceipt(db, r.fence, readApplied), "held", "reservation is not a result");
  assert.equal(await recordRuntimeOutcome(db, r.fence, { kind: "accepted" }), "accepted");
  receipts.exec("DELETE FROM applied");
  assert.equal(await acknowledgeRuntimeReceipt(db, r.fence, readApplied), "held");
  insert.run(r.attemptId);
  await assert.rejects(
    acknowledgeRuntimeReceipt(db, r.fence, async () => {
      throw Error("receipt unavailable");
    }),
    /unavailable/,
  );
  for (const [k, v] of Object.entries(r.fence)) {
    const receipt = { ...r.fence, [k]: typeof v === "number" ? v + 1 : `${v}-wrong` };
    assert.equal(await acknowledgeRuntimeReceipt(db, r.fence, async () => receipt), "held", k);
  }
  receipts.exec("UPDATE applied SET claimGeneration=3");
  assert.equal(await acknowledgeRuntimeReceipt(db, r.fence, readApplied), "held", "different recorded claim");
  receipts.exec("UPDATE applied SET claimGeneration=2");
  assert.equal(count("ai_runtime_source_holds"), 2);
  // Changed planner rows are neither evidence of settlement nor the original primary set.
  sql.exec("DELETE FROM ai_runtime_unit_sources WHERE source_id='s2'");
  assert.deepEqual(await Promise.all([1, 2].map(() => acknowledgeRuntimeReceipt(db, r.fence, readApplied))), [
    "complete",
    "complete",
  ]);
  assert.equal(count("ai_runtime_source_holds"), 0);
  receipts.exec("DELETE FROM applied");
  assert.equal(
    await acknowledgeRuntimeReceipt(db, r.fence, readApplied),
    "held",
    "a missing receipt cannot replay completion",
  );
  assert.equal(await recordRuntimeOutcome(db, r.fence, { kind: "accepted" }), "accepted");
  grant("g2");
  const u2 = addUnit("u", "g2");
  assert.equal((await reserveRuntimeHold(db, u2, () => ({ expiresAt: future }))).state, "denied");
});
test("partial hold, missing older snapshot, rolled back settlement and lost success response fail closed", async (t) => {
  const { db, sql, addSource, addUnit, count } = fixture(t);
  addSource("u", "s2", 1);
  const r = await reserveRuntimeHold(db, unit, permitFixture);
  assert.equal(r.state, "held");
  if (r.state !== "held") return;
  const f = r.fence;
  const rejected = { kind: "invalid_key", billing: "not_charged" } as const;
  sql.exec("DELETE FROM ai_runtime_source_holds WHERE source_id='s2'");
  assert.equal(await recordRuntimeOutcome(db, f, rejected), "conflict");
  assert.equal(count("ai_runtime_invalid_credentials"), 0);
  sql.prepare("INSERT INTO ai_runtime_source_holds VALUES('w','row','s2','v1',?)").run(f.attemptId);
  sql.exec(
    "CREATE TRIGGER fixture_fault BEFORE DELETE ON ai_runtime_work_holds BEGIN SELECT RAISE(ABORT,'fixture fault'); END;",
  );
  await assert.rejects(recordRuntimeOutcome(db, f, rejected), /fixture fault/);
  assert.equal(count("ai_runtime_invalid_credentials"), 0);
  assert.equal(count("ai_runtime_source_holds"), 2);
  assert.equal(sql.prepare("SELECT status FROM ai_runtime_attempts").get()?.status, "reserved");
  sql.exec("DROP TRIGGER fixture_fault");
  const lost: Pick<Db, "tx"> = {
    tx: async (...p) => {
      const result = await db.tx(...p);
      if (p[2] !== "read") throw Error("lost reply");
      return result;
    },
  };
  await assert.rejects(recordRuntimeOutcome(lost, f, rejected), /lost reply/);
  assert.equal(await recordRuntimeOutcome(db, { ...f }, rejected), "next");
  assert.equal(count("ai_runtime_invalid_credentials"), 1);
  assert.equal(count("ai_runtime_work_holds"), 0);
  sql.exec("DELETE FROM ai_runtime_invalid_credentials");
  const h = await reserveRuntimeHold(db, addUnit("old", "g", "older"), permitFixture);
  assert.equal(h.state, "held");
  if (h.state !== "held") return;
  sql.prepare("DELETE FROM ai_runtime_attempt_evidence WHERE attempt_id=?").run(h.attemptId);
  assert.equal(await recordRuntimeOutcome(db, h.fence, rejected), "conflict");
  assert.equal(count("ai_runtime_work_holds"), 1);
});
