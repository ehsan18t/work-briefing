import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type CalendarPayload, diffCalendarEvent } from "../src/calendar_sync.ts";
import { type Db, DbError, type Row, type Stmt } from "../src/db.ts";
import { body, cookies, HttpError } from "../src/http.ts";
import { getMeetingBriefForAlert } from "../src/meeting_context.ts";
import { migrations } from "../src/migrations.gen.ts";
import { inQuietHours, isWeekdayDay, matchScheduledTime, tickNotificationsForUser } from "../src/notify.ts";
import { addPersonalNote, editPersonalNote, listPersonalNotes } from "../src/personal_notes.ts";
import { dueDay } from "../src/ranking.ts";
import {
  addReminder,
  advanceReminderUtcIso,
  completeReminder,
  deleteReminder,
  latestDueRecurringIso,
  listReminders,
  localDateTimeToUtcIso,
  snoozeReminder,
  updateNotificationSettings,
} from "../src/reminders.ts";
import { validate } from "../src/settings.ts";
import { addTask, bulkReschedule, editTask } from "../src/tasks.ts";
import {
  armAiCapture,
  consumeAiCapture,
  disarmAiCapture,
  isSafeHttpUrl,
  parseTelegramCommand,
  safeTruncateHtml,
} from "../src/telegram.ts";
import { userBySession } from "../src/users.ts";
import { moneyWorker } from "./money_fixture.ts";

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

test("localDateTimeToUtcIso handles Asia/Dhaka, invalid dates, DST spring-forward, and dueDay negative offsets", () => {
  // Asia/Dhaka is UTC+06:00.
  assert.equal(localDateTimeToUtcIso("2026-12-10 18:30", "Asia/Dhaka"), "2026-12-10T12:30:00.000Z");
  assert.equal(localDateTimeToUtcIso("2026-12-10T09:00:00z", "Asia/Dhaka"), "2026-12-10T09:00:00.000Z");
  // Impossible calendar date / time rejected
  assert.throws(() => localDateTimeToUtcIso("2026-02-31 12:00", "Asia/Dhaka"));
  assert.throws(() => localDateTimeToUtcIso("2026-12-10 25:00", "Asia/Dhaka"));
  // DST spring-forward gap in America/New_York (2026-03-08 02:30 does not exist) must not jump backward to 01:30
  const dstIso = localDateTimeToUtcIso("2026-03-08 02:30", "America/New_York");
  assert.ok(Date.parse(dstIso) >= Date.parse("2026-03-08T07:00:00.000Z"));
  // Negative UTC offsets convert accurately in dueDay
  assert.equal(dueDay("2026-12-10T23:00:00-05:00", "Asia/Dhaka"), "2026-12-11");
  // Midnight wrap in matchScheduledTime
  assert.deepEqual(matchScheduledTime("00:00", "23:59", "2026-12-11"), { matched: true, dedupDay: "2026-12-10" });
});

test("inQuietHours handles overnight and daytime quiet windows", () => {
  assert.equal(inQuietHours("23:15", "22:30", "08:00"), true);
  assert.equal(inQuietHours("07:59", "22:30", "08:00"), true);
  assert.equal(inQuietHours("08:00", "22:30", "08:00"), false);
  assert.equal(inQuietHours("14:00", "22:30", "08:00"), false);
});

test("notification settings validate meeting offsets and HH:MM times", async (t) => {
  const clean = validate({
    notifications: { meeting_minutes_before: [1, 10, 5, 10], evening_time: "19:30" },
  });
  assert.deepEqual(clean.notifications.meeting_minutes_before, [10, 5, 1]);
  assert.equal(clean.notifications.evening_time, "19:30");

  assert.throws(() => validate({ notifications: { evening_time: "25:00" } }));
  assert.throws(() => validate({ notifications: { meeting_minutes_before: [0] } }));

  const { db, sql } = workspace();
  t.after(() => sql.close());
  const { session } = await moneyWorker(t, db, sql);
  const env = { CONTROL_DB_URL: "https://control.invalid", TURSO_GROUP_TOKEN: "fixture" } as Env;
  const user = await userBySession(env, session);
  assert.ok(user);
  const updated = await updateNotificationSettings(env, user, db, {
    meeting_minutes_before: [15, 5, 1],
    midday_nudge: false,
  });
  assert.deepEqual(updated.meeting_minutes_before, [15, 5, 1]);
  assert.equal(updated.midday_nudge, false);
  assert.equal(sql.prepare("SELECT version FROM settings WHERE id=1").get()?.version, 1);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM ai_transcript_owner_heads").get()?.n, 0);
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

  const { reminder: next, alreadyHandled } = await completeReminder(db, r.id, "Asia/Dhaka");
  assert.equal(alreadyHandled, false);
  assert.equal(next.done_at, null);
  assert.ok(next.remind_at > r.remind_at);

  // Double-tap with stale remind_at is idempotent
  const dup = await completeReminder(db, r.id, "Asia/Dhaka", r.remind_at);
  assert.equal(dup.alreadyHandled, true);
  assert.equal(dup.reminder.remind_at, next.remind_at);

  // Late completion past midnight does not skip today's future 21:00 occurrence
  const afterMidnight = Date.parse("2026-12-10T18:15:00Z"); // 2026-12-11 00:15 Asia/Dhaka
  const advanced = advanceReminderUtcIso("2026-12-10T15:00:00Z", "daily", "Asia/Dhaka", afterMidnight); // 2026-12-10 21:00 -> 2026-12-11 21:00
  assert.equal(advanced, "2026-12-11T15:00:00.000Z");

  assert.equal((await listReminders(db)).length, 1);
  await deleteReminder(db, r.id);
  assert.equal((await listReminders(db)).length, 0);

  // Deleting R-001 must not reuse R-001
  const r2 = await addReminder(db, "Asia/Dhaka", { title: "Second reminder", remind_at: "2026-12-12 10:00" });
  assert.equal(r2.id, "R-002");
});

test("diffCalendarEvent detects rescheduled, cancelled, and new upcoming meetings accurately", () => {
  const nowMs = Date.parse("2026-12-10T08:00:00Z");
  const base: CalendarPayload = {
    title: "Platform standup",
    status: "confirmed",
    start: "2026-12-10T09:30:00Z",
    end: "2026-12-10T10:00:00Z",
    my_rsvp: "accepted",
    organizer: "Alex",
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

test("parseTelegramCommand and AI arm/consume gate natural-language processing", async () => {
  assert.deepEqual(parseTelegramCommand("/ai Remind me at 6pm"), { cmd: "/ai", arg: "Remind me at 6pm" });
  assert.deepEqual(parseTelegramCommand("/ai@my_briefing_bot"), { cmd: "/ai", arg: "" });
  assert.deepEqual(parseTelegramCommand("/done@mybot T-042"), { cmd: "/done", arg: "T-042" });
  assert.equal(parseTelegramCommand("just a regular message"), null);

  const { db } = workspace();
  const t0 = Date.parse("2026-12-10T09:00:00Z");
  assert.equal(await consumeAiCapture(db, t0), false);

  await armAiCapture(db, t0);
  // Consumes once within 5 minutes
  assert.equal(await consumeAiCapture(db, t0 + 60_000), true);
  // Second call is disarmed
  assert.equal(await consumeAiCapture(db, t0 + 61_000), false);

  // Expired arm returns false
  await armAiCapture(db, t0);
  assert.equal(await consumeAiCapture(db, t0 + 6 * 60_000), false);

  // Explicit cancel disarms
  await armAiCapture(db, t0);
  await disarmAiCapture(db);
  assert.equal(await consumeAiCapture(db, t0 + 1_000), false);

  // Safe HTML truncation and URL validation
  assert.equal(isSafeHttpUrl("https://meet.google.com/abc-def"), true);
  assert.equal(isSafeHttpUrl("tel:+1234567890"), false);
  const longHtml = Array.from({ length: 120 }, (_, i) => `• <b>Item ${i}</b> <code>T-${i}</code>`).join("\n");
  const truncated = safeTruncateHtml(longHtml, 400);
  assert.ok(truncated.length <= 400);
  assert.equal((truncated.match(/<b>/g) ?? []).length, (truncated.match(/<\/b>/g) ?? []).length);
});

test("append_notes/append_body preserve newlines, empty bulkReschedule ids is a no-op, and personal note search scans beyond small limit", async () => {
  const { db } = workspace();
  const t = await addTask(db, { title: "Check list", scope: "personal" }, "web");
  const edited = await editTask(db, t.id, { revision: t.revision, append_notes: "Line 1\nLine 2" }, "web");
  assert.equal(edited.notes, "Line 1\nLine 2");

  const settings = validate({ user: { timezone: "UTC" } });
  const emptyMove = await bulkReschedule(db, settings, { to_date: "2026-12-20", ids: [] }, "bot");
  assert.equal(emptyMove.count, 0);

  for (let i = 1; i <= 8; i++) {
    await addPersonalNote(db, { title: i === 1 ? "Special medicine list" : `Note ${i}`, body: `Body ${i}` });
  }
  const found = await listPersonalNotes(db, { q: "medicine", limit: 3 });
  assert.equal(found.length, 1);
  assert.equal(found[0]?.title, "Special medicine list");
  const editedNote = await editPersonalNote(db, found[0]?.id ?? "P-001", { append_body: "A\nB" });
  assert.ok(editedNote.body.includes("A\nB"));
});

test("editTask preserves both my_due and user_project when due_date and project change together, and latestDueRecurringIso is O(1) across 20 years", async () => {
  const { db, sql } = workspace();
  const t = await addTask(db, { title: "Dual edit test", scope: "work" }, "web");
  await editTask(db, t.id, { revision: t.revision, due_date: "2026-12-20", project: "Alpha" }, "web");
  const raw = sql.prepare("SELECT facts_json, due_date, project FROM tasks WHERE id = ?").get(t.id) as {
    facts_json: string;
    due_date: string;
    project: string;
  };
  const facts = JSON.parse(raw.facts_json) as Record<string, unknown>;
  assert.equal(raw.due_date, "2026-12-20");
  assert.equal(raw.project, "Alpha");
  assert.equal(facts.my_due, true);
  assert.equal(facts.user_project, 1);

  // 20-year gap must resolve instantaneously in O(1) without looping
  const nowMs = Date.parse("2026-12-10T14:00:00Z"); // 20:00 Asia/Dhaka
  const daily = latestDueRecurringIso("2006-01-01T03:00:00Z", "daily", "Asia/Dhaka", nowMs); // 09:00 Asia/Dhaka
  assert.equal(daily, "2026-12-10T03:00:00.000Z");
  const weekly = latestDueRecurringIso("2006-01-02T03:00:00Z", "weekly", "Asia/Dhaka", nowMs); // Monday 09:00
  assert.equal(weekly, "2026-12-07T03:00:00.000Z"); // Most recent Monday before Thu Dec 10
  const monthly = latestDueRecurringIso("2006-01-31T03:00:00Z", "monthly", "Asia/Dhaka", nowMs); // 31st -> Nov 30
  assert.equal(monthly, "2026-11-30T03:00:00.000Z");

  // Monthly anchor on day 31 must never drift to 28 or return a past timestamp after Feb/Apr clamping
  const mar29 = Date.parse("2026-03-29T12:00:00Z");
  const nextFromJan31 = advanceReminderUtcIso("2026-01-31T09:00:00Z", "monthly", "UTC", mar29);
  assert.equal(nextFromJan31, "2026-03-31T09:00:00.000Z");
  assert.ok(Date.parse(nextFromJan31) > mar29);
  const may30 = Date.parse("2026-05-30T12:00:00Z");
  const nextFromMar31 = advanceReminderUtcIso("2026-03-31T09:00:00Z", "monthly", "UTC", may30);
  assert.equal(nextFromMar31, "2026-05-31T09:00:00.000Z");
  assert.ok(Date.parse(nextFromMar31) > may30);
});

test("Round 4 hardening: safeTruncateHtml single-line entities, midnight-wrap weekday, malformed cookie, monotonic task seq", async () => {
  // Single gigantic HTML line containing &amp; must not double-escape into &amp;amp;
  const singleLine = `<b>${"Alpha &amp; Beta ".repeat(40)}</b>`;
  const cut = safeTruncateHtml(singleLine, 120);
  assert.ok(cut.length <= 120);
  assert.ok(!cut.includes("&amp;amp;"));
  assert.ok(cut.includes("&amp;"));
  const allAmps = `<b>${"&amp;".repeat(1000)}</b>`;
  const cutAmps = safeTruncateHtml(allAmps, 3900);
  assert.ok(cutAmps.length <= 3900);
  assert.ok(!/&[a-z#0-9]*\n\.\.\.$/.test(cutAmps));

  // settings.ts rejects prototype-key lookups and dot-dot repo path segments
  assert.throws(() => validate({ llm: { profile: "toString" } }), /not one of llm\.profiles/);
  assert.throws(
    () => validate({ llm: { profiles: { test: { transcript: "toString", briefing: "constructor" } } } }),
    /is not defined/,
  );
  assert.throws(() => validate({ github: { repos: [{ repo: "../users", project: "" }] } }), /owner\/repo/);
  assert.throws(() => validate({ github: { repos: [{ repo: "owner/..", project: "" }] } }), /owner\/repo/);

  // http.body() rejects non-object JSON payloads with HTTP 400 instead of returning null/array
  for (const raw of ["null", "[]", '"hello"', "42"]) {
    const r = new Request("https://example.test/api/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: raw,
    });
    await assert.rejects(
      () => body(r),
      (err: unknown) => err instanceof HttpError && err.status === 400 && err.code === "bad_request",
    );
  }

  // Midnight-wrap weekday check: 2026-12-13 is Sunday, 2026-12-14 is Monday, 2026-12-11 is Friday, 2026-12-12 is Saturday
  const sunWrap = matchScheduledTime("00:00", "23:59", "2026-12-14");
  assert.equal(sunWrap.matched, true);
  assert.equal(sunWrap.dedupDay, "2026-12-13");
  assert.equal(isWeekdayDay(sunWrap.dedupDay), false);

  const friWrap = matchScheduledTime("00:00", "23:59", "2026-12-12");
  assert.equal(friWrap.matched, true);
  assert.equal(friWrap.dedupDay, "2026-12-11");
  assert.equal(isWeekdayDay(friWrap.dedupDay), true);

  // Malformed percent-encoding in an unrelated Cookie header must not throw URIError
  const req = new Request("https://example.test/api/me", {
    headers: { Cookie: "broken=%ZZ; wb_session=good%20val" },
  });
  const parsedCookies = cookies(req);
  assert.equal(parsedCookies.get("broken"), "%ZZ");
  assert.equal(parsedCookies.get("wb_session"), "good val");

  // addTask next_task_seq update is monotonic
  const { db, sql } = workspace();
  sql.prepare("INSERT OR REPLACE INTO sync_state(key, value) VALUES ('next_task_seq', '50')").run();
  const created = await addTask(db, { title: "Check seq", scope: "personal" }, "web");
  assert.equal(created.id, "T-050");
  const seqRow = sql.prepare("SELECT value FROM sync_state WHERE key = 'next_task_seq'").get() as { value: string };
  assert.equal(seqRow.value, "51");
});

test("getMeetingBriefForAlert uses 1 ws.many() subrequest on cache hit & miss, enforces work/non-RSVP guard, and renders AI vs deterministic Telegram alerts within budget", async (t) => {
  const { db, sql } = workspace();
  t.after(() => sql.close());

  const settings = validate({
    user: { name: "Ehsan Khan", email: "ehsan@example.test", timezone: "UTC" },
    calendar: { enabled: false },
    notifications: {
      enabled: true,
      meeting_reminders: true,
      meeting_minutes_before: [10],
      meeting_context_on_first: true,
    },
  });
  settings.notifications.quiet_start = "";
  settings.notifications.quiet_end = "";

  sql.exec("UPDATE google_connection SET generation = 3, status = 'connected'");
  const startIso = "2026-12-15T10:10:00Z";
  const nowMs = Date.parse("2026-12-15T10:00:00Z");

  const payload = {
    title: "Project Mohona Standup",
    status: "confirmed",
    start: startIso,
    end: "2026-12-15T10:40:00Z",
    my_rsvp: "accepted",
    organizer: "Ishmamur Rahman",
    organizer_email: "ishmamur@example.test",
    attendee_records: [
      { name: "Ehsan Khan", email: "ehsan@example.test", status: "accepted", self: true },
      { name: "Ishmamur Rahman", email: "ishmamur@example.test", status: "accepted" },
    ],
    attendee_count: 2,
    link: "https://calendar.google.com/event?eid=1",
    meet_link: "https://meet.google.com/abc-defg-hij",
  };
  sql
    .prepare(
      `INSERT INTO raw_items(source_key, source_type, container, thread_id, item_timestamp, modified_token, payload_json, fetched_at)
       VALUES ('calendar:primary:moh-1', 'calendar', 'primary', 'mohseries_R20261207T100000', ?, 'tok', ?, 'now')`,
    )
    .run(startIso, JSON.stringify(payload));

  sql
    .prepare(
      `INSERT INTO transcripts(file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at, calendar_series_id)
       VALUES ('doc-m1', 'Project Mohona Standup – 2026/12/11 – Notes by Gemini', '2026-12-11T12:00:00Z', '', ?, 'bundled', 'now', 'primary|mohseries')`,
    )
    .run(
      "meeting_date: '2026-12-11'\nsummary: Reviewed WIF.\nopen_questions:\n- Can we verify WIF on UAT?\ndecisions:\n- Split DevOps ticket.",
    );

  sql
    .prepare(
      `INSERT INTO tasks(id, title, project, scope, kind, source_id, status, requester, sources_json, created_at, updated_at, last_activity)
       VALUES ('T-101', 'Verify WIF on UAT', 'MOH', 'work', 'task', NULL, 'open', 'Ishmamur Rahman', '["transcript:doc-m1"]', '2026-12-11T00:00:00Z', '2026-12-11T12:00:00Z', '2026-12-11T12:00:00Z'),
              ('T-102', 'Personal gym payment', 'General', 'personal', 'task', NULL, 'open', 'Ishmamur Rahman', '[]', '2026-12-11T00:00:00Z', '2026-12-11T12:00:00Z', '2026-12-11T12:00:00Z'),
              ('T-103', 'RSVP Mohona Standup', 'General', 'work', 'rsvp', 'rsvp:mohseries', 'open', 'Ishmamur Rahman', '[]', '2026-12-11T00:00:00Z', '2026-12-11T12:00:00Z', '2026-12-11T12:00:00Z')`,
    )
    .run();

  sql
    .prepare(
      `INSERT INTO notes(id, type, title, who, due, link, sources_json, first_seen)
       VALUES ('W-001', 'waiting', 'Push Mohona PR 104', 'Ishmamur Rahman', NULL, '', '["transcript:doc-m1"]', '2026-12-11T12:00:00Z')`,
    )
    .run();

  // 1. Direct cache-miss call uses strictly 1 ws.many() call and excludes personal & RSVP tasks.
  let manyCalls = 0;
  const origMany = db.many.bind(db);
  db.many = async (stmts) => {
    manyCalls++;
    return origMany(stmts);
  };

  const missBrief = await getMeetingBriefForAlert(
    db,
    { source_key: "calendar:primary:moh-1", container: "primary", thread_id: "mohseries_R20261207T100000", payload },
    settings,
  );
  assert.equal(manyCalls, 1);
  assert.equal(missBrief.mode, "live");
  assert.deepEqual(
    missBrief.open_tasks.map((x) => x.id),
    ["T-101"],
  );
  assert.deepEqual(
    missBrief.waiting_on_others.map((w) => w.id),
    ["W-001"],
  );
  assert.equal(missBrief.latest_meeting?.file_id, "doc-m1");

  // 2. Deterministic/live Telegram alert formatting via tickNotificationsForUser.
  const sentTexts: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sentTexts.push(JSON.parse(String(init.body)).text);
    return Response.json({ ok: true });
  });
  const env = { TELEGRAM_BOT_TOKEN: "fixture" } as Env;
  const user = { id: "u1", email: "ehsan@example.test" } as Parameters<typeof tickNotificationsForUser>[2];

  // With tight budget (limit 5 -> initial read(1) + live-verify check(1) => budgetLeft=3 < 4),
  // alert still sends without spending a context lookup.
  const tightBudget = { used: 0, limit: 5 };
  manyCalls = 0;
  await tickNotificationsForUser(env, db, user, "chat", settings, {}, nowMs, false, tightBudget);
  assert.equal(manyCalls, 1);
  assert.equal(sentTexts.length, 1);
  assert.ok(!sentTexts[0]?.includes("You owe this meeting"));
  assert.ok(tightBudget.used <= tightBudget.limit);

  // Clear dedup and run with ample budget -> deterministic fallback format renders commitments, waiting, and last session.
  sql.exec("DELETE FROM notification_log");
  sentTexts.length = 0;
  const ampleBudget = { used: 0, limit: 10 };
  manyCalls = 0;
  await tickNotificationsForUser(env, db, user, "chat", settings, {}, nowMs, false, ampleBudget);
  assert.equal(manyCalls, 2); // 1 initial tick read + 1 getMeetingBriefForAlert
  assert.equal(sentTexts.length, 1);
  const detHtml = sentTexts[0] ?? "";
  assert.ok(detHtml.includes("<b>You owe this meeting</b>"));
  assert.ok(detHtml.includes("Verify WIF on UAT <code>T-101</code>"));
  assert.ok(!detHtml.includes("T-102"));
  assert.ok(!detHtml.includes("T-103"));
  assert.ok(detHtml.includes("<b>Waiting on others</b>"));
  assert.ok(detHtml.includes("Push Mohona PR 104"));
  assert.ok(detHtml.includes("<b>Last session (2026-12-11)</b>"));
  assert.ok(detHtml.includes("Can we verify WIF on UAT?"));

  // 3. Cached AI brief hit uses 1 ws.many() call and renders compact Prep points with inline <code>T-xxx</code>.
  sql
    .prepare(
      `INSERT INTO meeting_briefs(brief_key, series_key, event_key, input_hash, mode, brief_json, generated_at, updated_at)
       VALUES ('primary|mohseries', 'primary|mohseries', 'calendar:primary:moh-old', 'h1', 'ai', ?, '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
    )
    .run(
      JSON.stringify({
        version: 1,
        project: "MOH",
        prev_occurrence_at: "2026-12-11T10:00:00Z",
        series_docs: [],
        series_meeting_ids: ["doc-m1"],
        related_meeting_ids: [],
        prep_bullets: [
          { text: "Confirm UAT WIF verification status", refs: ["T-101"] },
          { text: "Personal task bullet must be dropped", refs: ["T-102"] },
          { text: "Check open UAT question from last session", refs: ["last_meeting"] },
        ],
        open_tasks: [
          { id: "T-101", edge: "series", reason: "Asked by Ishmamur" },
          { id: "T-102", edge: "attendee", reason: "Personal leak" },
        ],
        waiting_on_others: [{ id: "W-001", edge: "series", reason: "PR 104" }],
        done_since_last: [],
        notes: [],
      }),
    );

  sql.exec("DELETE FROM notification_log");
  sentTexts.length = 0;
  manyCalls = 0;
  const aiBudget = { used: 0, limit: 10 };
  await tickNotificationsForUser(env, db, user, "chat", settings, {}, nowMs, false, aiBudget);
  assert.equal(manyCalls, 2); // 1 initial tick read + 1 single-subrequest brief read
  assert.equal(sentTexts.length, 1);
  const aiHtml = sentTexts[0] ?? "";
  assert.ok(aiHtml.includes("<b>Prep points</b>"));
  assert.ok(aiHtml.includes("Confirm UAT WIF verification status <code>T-101</code>"));
  assert.ok(aiHtml.includes("Check open UAT question from last session"));
  assert.ok(!aiHtml.includes("T-102"));
  assert.ok(!aiHtml.includes("You owe this meeting"));

  // 4. Pre-0019 workspace (no meeting_briefs / calendar_series_id) runs cleanly in 1 ws.many() call inside tickNotificationsForUser.
  const preSql = new DatabaseSync(":memory:");
  t.after(() => preSql.close());
  for (const m of migrations.workspace) {
    if (m.version > 18) continue;
    for (const s of m.statements) preSql.exec(s);
  }
  preSql.exec("UPDATE google_connection SET generation = 3, status = 'connected'");
  preSql
    .prepare(
      `INSERT INTO raw_items(source_key, source_type, container, thread_id, item_timestamp, modified_token, payload_json, fetched_at)
       VALUES ('calendar:primary:moh-1', 'calendar', 'primary', 'mohseries', ?, 'tok', ?, 'now')`,
    )
    .run(startIso, JSON.stringify(payload));
  preSql
    .prepare(
      `INSERT INTO tasks(id, title, project, scope, kind, source_id, status, requester, sources_json, created_at, updated_at, last_activity)
       VALUES ('T-201', 'Pre-0019 commitment', 'MOH', 'work', 'task', NULL, 'open', 'Ishmamur Rahman', '[]', '2026-12-11T00:00:00Z', '2026-12-11T12:00:00Z', '2026-12-11T12:00:00Z')`,
    )
    .run();
  let preManyCalls = 0;
  const runPre = (q: string, args: readonly unknown[] = []): Row[] => {
    const stmt = preSql.prepare(q);
    if (stmt.columns().length) return stmt.all(...(args as (string | number | null)[])) as Row[];
    stmt.run(...(args as (string | number | null)[]));
    return [];
  };
  const preDb = {
    all: async (q: string, args?: readonly unknown[]) => runPre(q, args),
    one: async (q: string, args?: readonly unknown[]) => runPre(q, args)[0],
    run: async (q: string, args?: readonly unknown[]) => {
      runPre(q, args);
    },
    many: async (stmts: readonly Stmt[]) => {
      preManyCalls++;
      return stmts.map((s) => runPre(s.sql, s.args));
    },
  } as unknown as Db;

  sentTexts.length = 0;
  await tickNotificationsForUser(env, preDb, user, "chat", settings, {}, nowMs, false, { used: 0, limit: 10 });
  assert.equal(preManyCalls, 2); // 1 initial tick read + 1 pre-0019 fallback alert read (zero retries!)
  assert.equal(sentTexts.length, 1);
  assert.ok(sentTexts[0]?.includes("Pre-0019 commitment <code>T-201</code>"));
});
