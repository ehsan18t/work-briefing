import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { buildCalendarPayload, syncCalendarLive, verifyCalendarEventLive } from "../src/calendar_sync.ts";
import { tickNotificationsForUser } from "../src/notify.ts";
import type { User } from "../src/users.ts";
import { workspace } from "./money_fixture.ts";

const key = "calendar:primary:planning";
const now = Date.parse("2026-12-01T08:12:00Z");
const me = { self: true, displayName: "Me", responseStatus: "accepted" };
const guest = { displayName: "Guest", responseStatus: "tentative" };
const event = {
  id: "planning",
  summary: "Planning",
  organizer: { displayName: "Host" },
  attendees: [me, guest],
  start: { dateTime: "2026-12-01T08:22:00Z" },
  end: { dateTime: "2026-12-01T08:42:00Z" },
};

function fixture(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  const initial = { ...buildCalendarPayload(event, "", null), attached_docs: ["Agenda"] };
  sql.exec("UPDATE google_connection SET generation = 7, status = 'connected'");
  sql
    .prepare(`INSERT INTO raw_items(source_key,source_type,container,thread_id,item_timestamp,modified_token,payload_json,fetched_at)
    VALUES(?,'calendar','primary','series',?,'original',?,?)`)
    .run(key, initial.start, JSON.stringify(initial), initial.start);
  Object.assign(settings.calendar, { enabled: true, calendar_ids: ["primary"] });
  Object.assign(settings.notifications, {
    enabled: true,
    calendar_change_alerts: true,
    meeting_reminders: true,
    meeting_minutes_before: [10],
    meeting_context_on_first: false,
    quiet_start: "",
    quiet_end: "",
  });
  const env = { TELEGRAM_BOT_TOKEN: "fixture" } as Env;
  const user = { email: "fixture@example.test" } as User;
  const cache = { access: { token: "fixture", generation: 7 } };
  const provider = {
    event: { ...event } as Record<string, unknown>,
    reads: 0,
    sends: 0,
    replace: false,
    detach: false,
  };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.startsWith("https://api.telegram.org/")) {
      provider.sends++;
      return Response.json({ ok: true });
    }
    provider.reads++;
    if (provider.detach)
      sql.exec("UPDATE raw_items SET payload_json = json_remove(payload_json, '$.attached_doc_ids')");
    if (provider.replace) sql.exec("UPDATE google_connection SET generation = 8");
    return Response.json(url.includes("/events?") ? { items: [provider.event] } : provider.event);
  });
  const row = () => sql.prepare("SELECT * FROM raw_items WHERE source_key = ?").get(key);
  const payload = () => JSON.parse(String(row()?.payload_json));
  return {
    provider,
    row,
    payload,
    initial,
    writes: () => sql.prepare("SELECT total_changes() AS n").get()?.n,
    claims: () => sql.prepare("SELECT dedup_key FROM notification_log").all(),
    sync: () => syncCalendarLive(env, db, user, settings, "chat", cache, now),
    verify: () => verifyCalendarEventLive(env, db, user, settings, "chat", key, payload(), cache, now, undefined, 7),
    tick: () => tickNotificationsForUser(env, db, user, "chat", settings, cache, now, false, { used: 0, limit: 50 }),
  };
}

for (const path of ["sync", "verify"] as const) {
  test(`${path}: people-only updates preserve series, time and attachments without schedule alerts`, async (t) => {
    const f = fixture(t);
    const next = f.provider.event;
    next.organizer = { email: "new@example.test" };
    next.start = { dateTime: "2026-12-01T08:22:30Z" };
    await f[path]();
    assert.deepEqual(f.payload(), { ...f.initial, organizer: "new@example.test" });
    next.attendees = [me, { ...guest, responseStatus: "declined" }];
    await f[path]();
    assert.deepEqual(f.payload().attendees, ["Me (accepted)", "Guest (declined)"]);
    const writes = f.writes();
    await f[path]();
    delete next.organizer;
    Object.assign(next, { attendeesOmitted: true, attendees: [guest] });
    await f[path]();
    assert.equal(f.writes(), writes);
    Object.assign(next, { attendeesOmitted: false, attendees: [me] });
    await f[path]();
    assert.deepEqual(f.payload().attendees, ["Me (accepted)"]);
    assert.equal(f.payload().organizer, "");
    assert.deepEqual(f.payload().attached_docs, ["Agenda"]);
    assert.equal(f.row()?.thread_id, "series");
    assert.equal(f.row()?.item_timestamp, f.initial.start);
    assert.equal(f.provider.reads, 5);
    assert.equal(f.provider.sends, 0);
    assert.deepEqual(f.claims(), []);
  });

  test(`${path}: track attachment changes independently of roster and schedule`, async (t) => {
    const f = fixture(t);
    const file = { fileId: "doc1", mimeType: "application/vnd.google-apps.document" };
    f.provider.event.attachments = [file, file, { fileId: "other", mimeType: "image/png" }];
    await f[path]();
    assert.deepEqual(f.payload().attached_doc_ids, ["doc1"]);
    file.fileId = "doc2";
    await f[path]();
    assert.deepEqual(f.payload().attached_doc_ids, ["doc2"]);
    delete f.provider.event.attachments;
    await f[path]();
    assert.deepEqual(f.payload(), f.initial);
    assert.equal(f.provider.sends, 0);
  });

  test(`${path}: a delayed metadata edit cannot restore a concurrently detached note`, async (t) => {
    const f = fixture(t);
    const file = { fileId: "doc1", mimeType: "application/vnd.google-apps.document" };
    f.provider.event.attachments = [file];
    await f[path]();
    assert.deepEqual(f.payload().attached_doc_ids, ["doc1"]);
    f.provider.detach = true;
    f.provider.event.organizer = { displayName: "New host" };
    file.fileId = "doc2";
    await f[path]();
    assert.equal(f.payload().attached_doc_ids, undefined);
  });

  test(`${path}: complete empty list removes prior attendees; missing is equivalent`, async (t) => {
    const f = fixture(t);
    f.provider.event.recurringEventId = "series";
    f.provider.event.attendees = [guest];
    await f[path]();
    f.provider.event.attendees = [];
    await f[path]();
    assert.equal(f.payload().attendees, undefined);
    const writes = f.writes();
    delete f.provider.event.attendees;
    await f[path]();
    assert.equal(f.writes(), writes);
    assert.equal(f.provider.sends, 0);
  });

  test(`${path}: previous generation cannot update people`, async (t) => {
    const f = fixture(t);
    f.provider.replace = true;
    f.provider.event.organizer = { displayName: "Other" };
    await f[path]();
    assert.deepEqual(f.payload(), f.initial);
    assert.equal(f.provider.sends, 0);
  });
}

test("metadata-only verification still sends the scheduled reminder once", async (t) => {
  const f = fixture(t);
  f.provider.event.organizer = { displayName: "Other" };
  await f.tick();
  await f.tick();
  assert.equal(f.payload().organizer, "Other");
  assert.equal(f.provider.sends, 1);
  assert.equal(f.provider.reads, 1);
  assert.deepEqual(
    f.claims().map((row) => row.dedup_key),
    [`meeting:${key}:${Date.parse(f.initial.start)}:10`],
  );
});
