// Offline scheduling boundary. Control owns slot identity; a workspace run row is not an AI grant.
import type { Db, Row } from "./db.ts";

type Control = Pick<Db, "tx" | "one">;

export interface ScheduleTick {
  workspaceId: string; // The authenticated Control users.id, not a submitted URL or a display name.
  timeZone: string;
  atMs: number;
  morningHour: number;
}

function validInstant(ms: number): void {
  if (!Number.isSafeInteger(ms) || !Number.isFinite(new Date(ms).getTime())) {
    throw new RangeError("Invalid schedule time.");
  }
}

/** The full hourly identity is (workspaceId, hourKey). Aliases of the same zone yield the same key. */
export function scheduleOccurrence(atMs: number, timeZone: string) {
  validInstant(atMs);
  if (!timeZone?.trim()) throw new RangeError("Missing schedule timezone.");
  const parts = new Intl.DateTimeFormat("en-US", {
    calendar: "iso8601",
    numberingSystem: "latn",
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  }).formatToParts(atMs);
  const part = (name: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === name)?.value ?? "";
  const date = `${part("year")}-${part("month")}-${part("day")}`;
  const hour = part("hour");
  const zone = part("timeZoneName");
  const offset = zone === "GMT" ? "+00:00" : /^GMT([+-]\d\d:\d\d(?::\d\d)?)$/.exec(zone)?.[1];
  if (!offset || !/^\d{4}-\d\d-\d\d$/.test(date) || !/^([01]\d|2[0-3])$/.test(hour)) {
    throw new RangeError("Unrecognized schedule occurrence.");
  }
  return { hour: Number(hour), hourKey: `hour/${date}T${hour}${offset}`, morningKey: `morning/${date}` };
}

export interface ScheduleIntent {
  readonly workspaceId: string;
  readonly runId: string;
  readonly slotKey: string;
  readonly timeZone: string;
  // A morning intent may look up an EXPLICIT morning-stage binding only. Never grants authority by itself.
  // A missing binding, all hourly intents, and preexisting/direct jobs without a Control grant are source-only.
  readonly bindingContext: "morning" | null;
}

function readIntent(row: Row): ScheduleIntent {
  const { workspace_id: workspaceId, run_id: runId, slot_key: slotKey, time_zone: timeZone } = row;
  if (
    typeof workspaceId !== "string" ||
    !workspaceId ||
    typeof runId !== "string" ||
    !runId ||
    typeof slotKey !== "string" ||
    typeof timeZone !== "string" ||
    !timeZone ||
    !/^(morning\/\d{4}-\d\d-\d\d|hour\/\d{4}-\d\d-\d\dT\d\d[+-]\d\d:\d\d(:\d\d)?)$/.test(slotKey)
  ) {
    throw new Error("Invalid Control schedule intent.");
  }
  return { workspaceId, runId, slotKey, timeZone, bindingContext: slotKey.startsWith("morning/") ? "morning" : null };
}

/**
 * Record each observed due morning even while an earlier intent is selected but unresolved. Choose only one
 * intent per workspace; its selection survives busy/timeout/restart. Don't accumulate all missed hourly slots.
 * Never use users.last_scheduled_day or a workspace trigger string as a receipt for a scheduled run.
 */
async function reserveSchedule(control: Control, tick: ScheduleTick): Promise<ScheduleIntent | null> {
  if (!tick.workspaceId || tick.workspaceId.trim() !== tick.workspaceId) throw new RangeError("Invalid workspace ID.");
  if (!Number.isInteger(tick.morningHour) || tick.morningHour < 0 || tick.morningHour > 23) {
    throw new RangeError("Invalid morning hour.");
  }
  const { hour, hourKey, morningKey } = scheduleOccurrence(tick.atMs, tick.timeZone);
  const { workspaceId, timeZone } = tick;
  const results = await control.tx([
    // If we may already have queued an earlier run, first reconcile its original receipt; don't switch IDs.
    // Recording a due morning is independent of this selection and is not a queue/coverage receipt.
    ...(hour >= tick.morningHour
      ? [
          {
            sql: `INSERT INTO ai_schedule_intents(workspace_id,slot_key,run_id,time_zone) VALUES(?,?,?,?)
                ON CONFLICT(workspace_id,slot_key) DO NOTHING`,
            args: [workspaceId, morningKey, crypto.randomUUID(), timeZone],
          },
        ]
      : []),
    {
      sql: `INSERT INTO ai_schedule_intents(workspace_id,slot_key,run_id,time_zone)
            SELECT ?,?,?,? WHERE NOT EXISTS (
              SELECT 1 FROM ai_schedule_intents WHERE workspace_id=? AND queued_at_ms IS NULL
            ) AND NOT EXISTS (
              SELECT 1 FROM ai_schedule_intents WHERE workspace_id=? AND (slot_key=? OR covered_hour=?)
            )`,
      args: [workspaceId, hourKey, crypto.randomUUID(), timeZone, workspaceId, workspaceId, hourKey, hourKey],
    },
    {
      // Stay on an unresolved selected intent, otherwise process observed due mornings oldest first.
      // An hourly intent is only inserted above when there are no pending mornings.
      sql: `UPDATE ai_schedule_intents SET selected=1
       WHERE workspace_id=? AND slot_key=(
         SELECT slot_key FROM ai_schedule_intents
          WHERE workspace_id=? AND queued_at_ms IS NULL ORDER BY slot_key LIMIT 1
       ) AND NOT EXISTS (SELECT 1 FROM ai_schedule_intents WHERE workspace_id=? AND selected=1)`,
      args: [workspaceId, workspaceId, workspaceId],
    },
    {
      sql: "SELECT workspace_id,slot_key,run_id,time_zone FROM ai_schedule_intents WHERE workspace_id=? AND selected=1",
      args: [workspaceId],
    },
  ]);
  const row = results.at(-1)?.[0];
  return row ? readIntent(row) : null;
}

type QueueReceipt = {
  workspaceId: string;
  runId: string;
  slotKey: string;
  queuedAtMs: number; // Original authoritative queue time, not the time of the retry or delivery acknowledgment.
};

/**
 * Worker-only enqueue adapter. Atomically enqueue by the reserved run ID iff idle, or return its original
 * receipt even if the run has since finished. A different active run (including a legacy scheduled one)
 * is "busy"; it cannot be used as evidence. This callback must not dispatch, accept runner-supplied
 * grants/receipts, or refreeze AI policy on retry. Only the separate dispatch path owns the launch CAS.
 */
export type QueueScheduled = (
  intent: ScheduleIntent,
) => Promise<{ kind: "busy" } | { kind: "queued"; receipt: QueueReceipt }>;

export type ScheduleOutcome = { status: "covered" } | { status: "deferred" | "queued"; intent: ScheduleIntent };

/**
 * At most one intent per call. Budget for one Control reservation, the queue adapter, and one confirmation
 * in the existing fair scheduler BEFORE starting; this helper has no cron or network/dispatch hooks.
 */
export async function advanceSchedule(
  control: Control,
  tick: ScheduleTick,
  queue: QueueScheduled,
): Promise<ScheduleOutcome> {
  const intent = await reserveSchedule(control, tick);
  if (!intent) return { status: "covered" };
  const result = await queue(intent);
  if (result.kind === "busy") return { status: "deferred", intent };

  const { receipt } = result;
  if (
    receipt.workspaceId !== intent.workspaceId ||
    receipt.slotKey !== intent.slotKey ||
    receipt.runId !== intent.runId
  ) {
    throw new Error("Queue receipt did not match the reserved schedule intent.");
  }
  validInstant(receipt.queuedAtMs);
  const coveredHour =
    intent.bindingContext === "morning"
      ? scheduleOccurrence(receipt.queuedAtMs, intent.timeZone).hourKey
      : intent.slotKey;
  // A morning covers only the occurrence it was actually queued in, not a later retry's wall clock.
  // Repeated confirmation, e.g. after an unknown commit acknowledgment, can only match the original receipt.
  const stored = await control.one(
    `UPDATE ai_schedule_intents SET queued_at_ms=?,covered_hour=?,selected=0
     WHERE workspace_id=? AND slot_key=? AND run_id=? AND
       ((selected=1 AND queued_at_ms IS NULL) OR (queued_at_ms=? AND covered_hour=?)) RETURNING run_id`,
    [
      receipt.queuedAtMs,
      coveredHour,
      intent.workspaceId,
      intent.slotKey,
      intent.runId,
      receipt.queuedAtMs,
      coveredHour,
    ],
  );
  if (!stored) throw new Error("Schedule confirmation conflicted with the Control reservation.");
  return { status: "queued", intent };
}
