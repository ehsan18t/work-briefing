import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { advanceSchedule, type QueueScheduled, type ScheduleIntent, scheduleOccurrence } from "../src/ai_schedule.ts";
import type { Db, Row, Stmt } from "../src/db.ts";

// Two independent offline stores: real SQLite Control transactions + a fake, idempotent workspace queue.
// In particular a lost acknowledgment does NOT roll back the other database.
function fixture(t: TestContext) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(`CREATE TABLE ai_schedule_intents(
    workspace_id TEXT NOT NULL, slot_key TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE, time_zone TEXT NOT NULL,
    queued_at_ms INTEGER, covered_hour TEXT, selected INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(workspace_id,slot_key),
    CHECK ((queued_at_ms IS NULL) = (covered_hour IS NULL)),
    CHECK (selected IN (0,1) AND (queued_at_ms IS NULL OR selected=0))
  );
  CREATE UNIQUE INDEX ai_schedule_selected ON ai_schedule_intents(workspace_id) WHERE selected=1;
  CREATE INDEX ai_schedule_pending ON ai_schedule_intents(workspace_id,slot_key) WHERE queued_at_ms IS NULL;
  CREATE INDEX ai_schedule_hour_coverage ON ai_schedule_intents(workspace_id,covered_hour) WHERE covered_hour IS NOT NULL;`);
  const exec = (s: Stmt) => sql.prepare(s.sql).all(...(s.args ?? [])) as Row[];
  const control: Pick<Db, "tx" | "one"> = {
    async tx(stmts) {
      sql.exec("BEGIN IMMEDIATE");
      try {
        const rows = stmts.map(exec);
        sql.exec("COMMIT");
        return rows;
      } catch (e) {
        sql.exec("ROLLBACK");
        throw e;
      }
    },
    async one(query, args = []) {
      return exec({ sql: query, args })[0];
    },
  };
  const state = {
    atMs: Date.parse("2026-12-01T08:00:00Z"),
    active: new Map<string, string>(),
    runs: new Map<string, { intent: ScheduleIntent; queuedAtMs: number }>(),
    inserts: 0,
  };
  const queue: QueueScheduled = async (intent) => {
    const known = state.runs.get(intent.runId);
    if (!known && state.active.has(intent.workspaceId)) return { kind: "busy" };
    const record = known ?? { intent, queuedAtMs: state.atMs };
    if (!known) {
      state.runs.set(intent.runId, record);
      state.active.set(intent.workspaceId, intent.runId);
      state.inserts++;
    }
    return {
      kind: "queued",
      receipt: {
        workspaceId: record.intent.workspaceId,
        slotKey: record.intent.slotKey,
        runId: record.intent.runId,
        queuedAtMs: record.queuedAtMs,
      },
    };
  };
  const tick = (at = state.atMs, timeZone = "UTC", workspaceId = "a", morningHour = 8) => ({
    workspaceId,
    atMs: at,
    timeZone,
    morningHour,
  });
  return { sql, state, control, queue, tick };
}

test("hour identity uses civil date, hour and actual offset; local midnight and fractional offsets are unambiguous", () => {
  const time = Date.parse("2026-01-01T18:45:00Z");
  assert.deepEqual(scheduleOccurrence(time, "Asia/Kathmandu"), {
    morningKey: "morning/2026-01-02",
    hourKey: "hour/2026-01-02T00+05:45",
    hour: 0,
  });
  assert.deepEqual(scheduleOccurrence(time, "Asia/Katmandu"), scheduleOccurrence(time, "Asia/Kathmandu"));
  assert.deepEqual(
    scheduleOccurrence(time + 29 * 60_000, "Asia/Kathmandu"),
    scheduleOccurrence(time, "Asia/Kathmandu"),
  );
  assert.equal(scheduleOccurrence(time, "Etc/UTC").hourKey, "hour/2026-01-01T18+00:00");
});

test("spring gap has no phantom hour and a missed morning hour is eligible at the first available later hour", async (t) => {
  const { state, tick, control, queue } = fixture(t);
  const tz = "America/New_York";
  state.atMs = Date.parse("2026-03-08T06:59Z");
  const before = await advanceSchedule(control, tick(state.atMs, tz, "a", 2), queue);
  assert.ok(before.status === "queued");
  assert.equal(before.intent.slotKey, "hour/2026-03-08T01-05:00");
  assert.equal(before.intent.bindingContext, null);
  state.active.clear();
  state.atMs += 60_000;
  const after = await advanceSchedule(control, tick(state.atMs, tz, "a", 2), queue);
  assert.ok(after.status === "queued");
  assert.equal(after.intent.slotKey, "morning/2026-03-08");
  assert.equal(after.intent.bindingContext, "morning");
  assert.equal((await advanceSchedule(control, tick(state.atMs, tz, "a", 2), queue)).status, "covered");
});

test("DST fall fold has two hourly slots but just one morning, and a morning only covers its own occurrence", async (t) => {
  const { state, sql, tick, control, queue } = fixture(t);
  const tz = "America/New_York";
  state.atMs = Date.parse("2026-11-01T05:15Z");
  assert.equal(scheduleOccurrence(state.atMs, tz).hourKey, "hour/2026-11-01T01-04:00");
  const first = await advanceSchedule(control, tick(state.atMs, tz, "a", 1), queue);
  assert.ok(first.status === "queued" && first.intent.slotKey === "morning/2026-11-01");
  assert.equal((await advanceSchedule(control, tick(state.atMs, tz, "a", 1), queue)).status, "covered");
  state.active.clear();
  state.atMs += 3_600_000;
  const second = await advanceSchedule(control, tick(state.atMs, tz, "a", 1), queue);
  assert.ok(second.status === "queued" && second.intent.slotKey === "hour/2026-11-01T01-05:00");
  assert.equal(second.intent.bindingContext, null);
  assert.equal((await advanceSchedule(control, tick(state.atMs, tz, "a", 1), queue)).status, "covered");
  assert.equal(state.inserts, 2);
  assert.equal(sql.prepare("SELECT count(*) n FROM ai_schedule_intents WHERE slot_key LIKE 'morning/%'").get()?.n, 1);
});

test("workspace identities never collide, and an unrelated active run consumes neither slot", async (t) => {
  const { state, sql, tick, control, queue } = fixture(t);
  state.active.set("a", "legacy-run-with-trigger-schedule");
  const attempts = await Promise.all(Array.from({ length: 4 }, () => advanceSchedule(control, tick(), queue)));
  for (const outcome of attempts) {
    assert.ok(outcome.status === "deferred");
    assert.equal(outcome.intent.slotKey, "morning/2026-12-01");
    assert.notEqual(outcome.intent.runId, "legacy-run-with-trigger-schedule");
  }
  assert.equal(state.inserts, 0);
  assert.equal(
    sql.prepare("SELECT count(*) n FROM ai_schedule_intents WHERE queued_at_ms IS NULL AND covered_hour IS NULL").get()
      ?.n,
    1,
  );
  const other = await advanceSchedule(control, tick(state.atMs, "UTC", "b"), queue);
  assert.ok(other.status === "queued");
  state.active.delete("a");
  state.atMs += 15 * 60_000;
  const retry = await advanceSchedule(control, tick(), queue);
  assert.ok(retry.status === "queued" && attempts[0]?.status === "deferred");
  assert.equal(retry.intent.runId, attempts[0].intent.runId);
  assert.notEqual(retry.intent.runId, other.intent.runId);
  assert.equal((await advanceSchedule(control, tick(), queue)).status, "covered");
  assert.equal(state.inserts, 2);
});

test("deferred morning crossing into a new hour coalesces the actual queue hour (not the blocked hour)", async (t) => {
  const { state, sql, tick, control, queue } = fixture(t);
  state.active.set("a", "interactive");
  assert.equal((await advanceSchedule(control, tick(), queue)).status, "deferred");
  state.active.clear();
  state.atMs += 3_600_000;
  const outcome = await advanceSchedule(control, tick(), queue);
  assert.ok(outcome.status === "queued");
  assert.equal(outcome.intent.slotKey, "morning/2026-12-01");
  assert.equal(
    sql.prepare("SELECT covered_hour FROM ai_schedule_intents").get()?.covered_hour,
    "hour/2026-12-01T09+00:00",
  );
  assert.equal((await advanceSchedule(control, tick(), queue)).status, "covered");
  assert.equal(state.inserts, 1);
});

test("a busy prior hourly cannot erase due mornings across local midnight, even after a lost queue ACK", async (t) => {
  const { state, sql, tick, control, queue } = fixture(t);
  const atLocal = (local: string) => {
    state.atMs = Date.parse(`${local}:00+06:00`);
    return tick(state.atMs, "Asia/Dhaka");
  };
  state.active.set("a", "unrelated-active-run");
  const prior = await advanceSchedule(control, atLocal("2026-12-01T07:45"), queue);
  assert.ok(prior.status === "deferred" && prior.intent.slotKey === "hour/2026-12-01T07+06:00");
  for (const local of ["2026-12-01T08:00", "2026-12-01T23:45", "2026-12-02T00:00", "2026-12-02T08:00"]) {
    const busy = await advanceSchedule(control, atLocal(local), queue);
    assert.ok(busy.status === "deferred" && busy.intent.runId === prior.intent.runId);
  }
  assert.equal(state.inserts, 0);
  const recorded = sql
    .prepare("SELECT slot_key,run_id FROM ai_schedule_intents WHERE slot_key LIKE 'morning/%' ORDER BY slot_key")
    .all();
  assert.deepEqual(
    recorded.map((row) => row.slot_key),
    ["morning/2026-12-01", "morning/2026-12-02"],
  );
  assert.equal(sql.prepare("SELECT count(*) n FROM ai_schedule_intents WHERE covered_hour IS NOT NULL").get()?.n, 0);
  state.active.clear();
  const earlierHourly = await advanceSchedule(control, atLocal("2026-12-02T08:15"), queue);
  assert.ok(earlierHourly.status === "queued" && earlierHourly.intent.runId === prior.intent.runId);
  state.active.clear();
  await assert.rejects(
    advanceSchedule(control, atLocal("2026-12-02T08:30"), async (intent) => {
      assert.equal(intent.runId, recorded[0]?.run_id);
      await queue(intent);
      throw new Error("lost morning queue ACK");
    }),
    /lost morning queue ACK/,
  );
  state.active.clear();
  const firstMorning = await advanceSchedule(control, atLocal("2026-12-02T09:00"), queue);
  assert.ok(firstMorning.status === "queued" && firstMorning.intent.runId === recorded[0]?.run_id);
  assert.equal(state.inserts, 2);
  const secondMorning = await advanceSchedule(control, atLocal("2026-12-02T09:15"), queue);
  assert.ok(secondMorning.status === "queued" && secondMorning.intent.runId === recorded[1]?.run_id);
  assert.equal((await advanceSchedule(control, atLocal("2026-12-02T09:30"), queue)).status, "covered");
  assert.equal(state.inserts, 3);
  assert.deepEqual(
    sql
      .prepare("SELECT covered_hour FROM ai_schedule_intents WHERE slot_key LIKE 'morning/%' ORDER BY slot_key")
      .all()
      .map((row) => row.covered_hour),
    ["hour/2026-12-02T08+06:00", "hour/2026-12-02T09+06:00"],
  );
});

test("queue ACK lost and run finishes before next hour: retain run and original queue instant; don't cover next hour", async (t) => {
  const { state, tick, control, queue } = fixture(t);
  await assert.rejects(
    advanceSchedule(control, tick(), async (intent) => {
      await queue(intent);
      throw new Error("lost queue ACK");
    }),
    /lost queue ACK/,
  );
  const [original] = state.runs.keys();
  state.active.clear(); // Finished; lookup of the original receipt still succeeds.
  state.atMs += 3_600_000;
  const recovered = await advanceSchedule(control, tick(), queue);
  assert.ok(recovered.status === "queued" && recovered.intent.runId === original);
  assert.equal(state.inserts, 1);
  const next = await advanceSchedule(control, tick(), queue);
  assert.ok(next.status === "queued" && next.intent.slotKey === "hour/2026-12-01T09+00:00");
  assert.equal(next.intent.bindingContext, null);
});

test("lost Control reserve or confirmation acknowledgments do not enqueue a second run", async (t) => {
  const { state, tick, control, queue } = fixture(t);
  const lostReserve = {
    ...control,
    tx: async (...args: Parameters<typeof control.tx>) => {
      await control.tx(...args);
      throw new Error("lost reserve ACK");
    },
  };
  await assert.rejects(advanceSchedule(lostReserve, tick(), queue), /lost reserve ACK/);
  assert.equal(state.inserts, 0);
  const lostConfirmation = {
    ...control,
    one: async (...args: Parameters<typeof control.one>) => {
      await control.one(...args);
      throw new Error("lost confirmation ACK");
    },
  };
  await assert.rejects(advanceSchedule(lostConfirmation, tick(), queue), /lost confirmation ACK/);
  assert.equal((await advanceSchedule(control, tick(), queue)).status, "covered");
  assert.equal(state.inserts, 1);
});

test("overlapping ticks can only confirm one immutable receipt; conflict cannot replace original queue time", async (t) => {
  const { sql, state, tick, control, queue } = fixture(t);
  let release: () => void = () => {};
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sawQueue: () => void = () => {};
  const queued = new Promise<void>((resolve) => {
    sawQueue = resolve;
  });
  const overlap = advanceSchedule(control, tick(), async (intent) => {
    const result = await queue(intent);
    sawQueue();
    await barrier;
    assert.ok(result.kind === "queued");
    return { kind: "queued", receipt: { ...result.receipt, queuedAtMs: result.receipt.queuedAtMs + 1 } };
  });
  await queued;
  const confirmed = await advanceSchedule(control, tick(), queue);
  assert.ok(confirmed.status === "queued");
  release();
  await assert.rejects(overlap, /conflicted/);
  assert.equal(sql.prepare("SELECT queued_at_ms FROM ai_schedule_intents").get()?.queued_at_ms, state.atMs);
  assert.equal(state.inserts, 1);
});

test("malformed/cross-workspace, wrong-slot or unrelated-ID receipt cannot consume slots", async (t) => {
  const { state, sql, tick, control } = fixture(t);
  for (const mutation of [
    { workspaceId: "other" },
    { runId: "manual" },
    { slotKey: "hour/2026-12-01T08+00:00" },
    { queuedAtMs: NaN },
  ]) {
    await assert.rejects(
      advanceSchedule(control, tick(), async (intent) => ({
        kind: "queued",
        receipt: { ...intent, queuedAtMs: state.atMs, ...mutation },
      })),
    );
  }
  assert.equal(sql.prepare("SELECT queued_at_ms FROM ai_schedule_intents").get()?.queued_at_ms, null);
});

test("invalid clock, timezone, morning settings and workspace ID fail closed before queue/reservation", async (t) => {
  const { sql, tick, control, queue } = fixture(t);
  for (const mutation of [
    { atMs: NaN },
    { timeZone: "" },
    { timeZone: "not/a/zone" },
    { morningHour: 24 },
    { morningHour: 1.5 },
    { workspaceId: "" },
  ]) {
    await assert.rejects(advanceSchedule(control, { ...tick(), ...mutation }, queue));
  }
  assert.equal(sql.prepare("SELECT count(*) n FROM ai_schedule_intents").get()?.n, 0);
});
