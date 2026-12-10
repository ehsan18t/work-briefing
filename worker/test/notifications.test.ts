import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type CalendarPayload, diffCalendarEvent } from "../src/calendar_sync.ts";
import { type Db, DbError, type Row, type Stmt } from "../src/db.ts";
import { migrations } from "../src/migrations.gen.ts";
import { inQuietHours } from "../src/notify.ts";
import {
  addReminder,
  completeReminder,
  deleteReminder,
  listReminders,
  localDateTimeToUtcIso,
  snoozeReminder,
  updateNotificationSettings,
} from "../src/reminders.ts";
import { validate } from "../src/settings.ts";

function workspace(): { db: Db; sql: DatabaseSync } {
  const sql = new DatabaseSync(":memory:");
  for (const m of migrations.workspace) for (const s of m.statements) sql.exec(s);
  const runStmt = (q: string, args: readonly unknown[] = []): Row[] => {
    const stmt = sql.prepare(q);
    if (stmt.columns().length) return stmt.all(...(args as (string | number | null)[])) as Row[];
    stmt.run(...(args as (string | number | null)[]));
    return [];
  };
  const db = {
    all: async (q: string, args?: readonly unknown[]) => {
      await Promise.resolve();
      return runStmt(q, args);
    },
    one: async (q: string, args?: readonly unknown[]) => {
      await Promise.resolve();
      return runStmt(q, args)[0];
    },
    run: async (q: string, args?: readonly unknown[]) => {
      await Promise.resolve();
      runStmt(q, args);
    },
    many: async (stmts: readonly Stmt[]) => {
      await Promise.resolve();
      return stmts.map((s) => runStmt(s.sql, s.args));
    },
    tx: async (stmts: readonly Stmt[], guard?: Stmt) => {
      await Promise.resolve();
      sql.exec("BEGIN IMMEDIATE");
      try {
        if (guard) {
          const check = runStmt(`SELECT CASE WHEN (${guard.sql}) THEN 1 ELSE 0 END AS ok`, guard.args);
          if (!check[0]?.ok) throw new DbError("guard failed", true);
        }
        const out = stmts.map((s) => runStmt(s.sql, s.args));
        sql.exec("COMMIT");
        return out;
      } catch (err) {
        sql.exec("ROLLBACK");
        if (err instanceof DbError) throw err;
        throw new DbError(err instanceof Error ? err.message : String(err));
      }
    },
  } as unknown as Db;
  return { db, sql };
}

test("localDateTimeToUtcIso converts Asia/Dhaka wall clock to UTC accurately", () => {
  // Asia/Dhaka is UTC+06:00.
  assert.equal(localDateTimeToUtcIso("2026-12-10 18:30", "Asia/Dhaka"), "2026-12-10T12:30:00.000Z");
  assert.equal(localDateTimeToUtcIso("2026-12-10T09:00:00Z", "Asia/Dhaka"), "2026-12-10T09:00:00.000Z");
});

test("inQuietHours handles overnight and daytime quiet windows", () => {
  assert.equal(inQuietHours("23:15", "22:30", "08:00"), true);
  assert.equal(inQuietHours("07:59", "22:30", "08:00"), true);
  assert.equal(inQuietHours("08:00", "22:30", "08:00"), false);
  assert.equal(inQuietHours("14:00", "22:30", "08:00"), false);
});

test("notification settings validate meeting offsets and HH:MM times", async () => {
  const clean = validate({
    notifications: { meeting_minutes_before: [1, 10, 5, 10], evening_time: "19:30" },
  });
  assert.deepEqual(clean.notifications.meeting_minutes_before, [10, 5, 1]);
  assert.equal(clean.notifications.evening_time, "19:30");

  assert.throws(() => validate({ notifications: { evening_time: "25:00" } }));
  assert.throws(() => validate({ notifications: { meeting_minutes_before: [0] } }));

  const { db } = workspace();
  const updated = await updateNotificationSettings(db, { meeting_minutes_before: [15, 5, 1], midday_nudge: false });
  assert.deepEqual(updated.meeting_minutes_before, [15, 5, 1]);
  assert.equal(updated.midday_nudge, false);
});

test("reminders support add, snooze, recurring completion, and delete", async () => {
  const { db } = workspace();
  const r = await addReminder(db, "Asia/Dhaka", {
    title: "Buy medicines",
    remind_at: "2026-12-10 18:00",
    repeat_rule: "daily",
  });
  assert.equal(r.id, "R-001");
  assert.equal(r.remind_at, "2026-12-10T12:00:00.000Z");

  const snoozed = await snoozeReminder(db, r.id, "Asia/Dhaka", { minutes: 30 });
  assert.equal(snoozed.sent_at, null);

  const next = await completeReminder(db, r.id, "Asia/Dhaka");
  assert.equal(next.done_at, null);
  assert.ok(next.remind_at > r.remind_at);

  assert.equal((await listReminders(db)).length, 1);
  await deleteReminder(db, r.id);
  assert.equal((await listReminders(db)).length, 0);
});

test("diffCalendarEvent detects rescheduled, cancelled, and new upcoming meetings accurately", () => {
  const nowMs = Date.parse("2026-12-10T08:00:00Z");
  const base: CalendarPayload = {
    title: "ENS standup",
    status: "confirmed",
    start: "2026-12-10T09:30:00Z",
    end: "2026-12-10T10:00:00Z",
    my_rsvp: "accepted",
    organizer: "Yamin",
    link: "",
    meet_link: "https://meet.google.com/abc",
    event_type: "default",
    has_call: true,
  };

  // Unchanged
  assert.equal(diffCalendarEvent(base, { ...base }, nowMs, true), null);

  // Rescheduled
  const moved = diffCalendarEvent(base, { ...base, start: "2026-12-10T11:00:00Z" }, nowMs, true);
  assert.deepEqual(moved, {
    kind: "rescheduled",
    oldStart: "2026-12-10T09:30:00Z",
    newStart: "2026-12-10T11:00:00Z",
  });

  // Cancelled
  const cancelled = diffCalendarEvent(base, { ...base, status: "cancelled" }, nowMs, true);
  assert.deepEqual(cancelled, { kind: "cancelled", oldStart: "2026-12-10T09:30:00Z" });

  // Newly added today
  const added = diffCalendarEvent(null, base, nowMs, true);
  assert.deepEqual(added, { kind: "new", start: "2026-12-10T09:30:00Z" });

  // Brand new empty DB does not spam
  assert.equal(diffCalendarEvent(null, base, nowMs, false), null);

  // Declined and marker events are ignored
  assert.equal(diffCalendarEvent(null, { ...base, my_rsvp: "declined" }, nowMs, true), null);
  assert.equal(diffCalendarEvent(null, { ...base, event_type: "workingLocation" }, nowMs, true), null);
});
