import assert from "node:assert/strict";
import { test } from "node:test";
import { tickNotificationsForUser } from "../src/notify.ts";
import {
  addReminder,
  completeReminder,
  deleteReminder,
  getReminder,
  latestDueRecurringIso,
  snoozeReminder,
  snoozeSentReminder,
} from "../src/reminders.ts";
import type { User } from "../src/users.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

const monthly = { title: "Review", remind_at: "2028-01-31 09:00", repeat_rule: "monthly" };
const zone = "America/New_York";

test("REST and MCP preserve the month-end anchor across early Done, February and snooze", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2028-01-01T00:00Z"));
  const { db, sql } = workspace();
  const { request, session, rpc } = await moneyWorker(t, db, sql);
  async function post(path: string, data: object) {
    const res = await request(
      new Request(`https://app.invalid/api/reminders${path}`, {
        method: "POST",
        headers: {
          Cookie: `wb_session=${session}`,
          "Content-Type": "application/json",
          "X-Requested-With": "briefing",
        },
        body: JSON.stringify(data),
      }),
    );
    assert.ok(res.ok, await res.clone().text());
    return (await res.json()).reminder;
  }
  const { id, remind_at } = await post("", monthly);
  const feb = await post(`/${id}/complete`, {});
  assert.equal(feb.remind_at, "2028-02-29T03:00:00.000Z");
  assert.equal((await completeReminder(db, id, "Asia/Dhaka", remind_at)).alreadyHandled, true);
  await rpc("snooze_reminder", { id, remind_at: "2028-03-01 13:40" });
  const march = (await rpc("complete_reminder", { id })).reminder;
  assert.equal(march.remind_at, "2028-03-31T03:00:00.000Z");
  assert.ok(!("recurrence_anchor" in march));
  assert.equal((await post(`/${id}/complete`, {})).remind_at, "2028-04-30T03:00:00.000Z");
  assert.equal((await post(`/${id}/complete`, {})).remind_at, "2028-05-31T03:00:00.000Z");
});

test("the creation transaction and delete own only the recurring reminder's metadata", async () => {
  const { db, sql } = workspace();
  const count = () => sql.prepare("SELECT count(*) n FROM meta WHERE key LIKE 'reminder-anchor:%'").get()?.n;
  sql.exec("CREATE TRIGGER fail_anchor BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT,'no anchor'); END");
  await assert.rejects(addReminder(db, "UTC", monthly), /no anchor/);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM reminders").get()?.n, 0);
  const once = await addReminder(db, "UTC", { ...monthly, repeat_rule: "" });
  assert.equal(once.id, "R-001");
  sql.exec("DROP TRIGGER fail_anchor");
  const recurring = await addReminder(db, "UTC", monthly);
  await deleteReminder(db, once.id);
  assert.equal(count(), 1);
  await deleteReminder(db, recurring.id);
  assert.equal(count(), 0);
});

test("linked plan completion consumes the observed February occurrence without shifting March", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2028-02-29T03:01Z"));
  const { db, sql, settings } = workspace();
  const { api } = await moneyWorker(t, db, sql);
  const { planned } = await api("POST", "planned", { title: "Review", amount: 90 });
  const { id } = await addReminder(db, settings.user.timezone, monthly);
  sql.prepare("UPDATE money_planned_expenses SET reminder_id=? WHERE id=?").run(id, planned.id);
  await snoozeReminder(db, id, settings.user.timezone, { remind_at: "2028-02-29 09:00" });
  await api("POST", `planned/${planned.id}/pay`, { amount: 90 });
  assert.equal((await getReminder(db, id)).remind_at, "2028-03-31T03:00:00.000Z");
});

test("legacy Telegram snooze captures only a matching delivery, preserving the pre-snooze weekday and time", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2028-02-01T18:00Z"));
  const { db, sql } = workspace();
  const { id, remind_at } = await addReminder(db, zone, { ...monthly, repeat_rule: "weekly" });
  sql.exec("DELETE FROM meta WHERE key LIKE 'reminder-anchor:%'; UPDATE reminders SET sent_at='sent'");
  const later = "2028-02-01T17:00:00.000Z";
  assert.equal(await snoozeSentReminder(db, id, remind_at, "stale", later, zone), false);
  assert.equal(sql.prepare("SELECT value FROM meta WHERE key LIKE 'reminder-anchor:%'").get(), undefined);
  assert.equal(await snoozeSentReminder(db, id, remind_at, "sent", later, zone), true);
  assert.equal((await completeReminder(db, id, zone)).reminder.remind_at, "2028-02-07T14:00:00.000Z");
});

test("daily Done returns to 02:30 after a DST gap for both local and explicit ISO inputs", async (t) => {
  let now = Date.parse("2026-03-07T07:30Z");
  t.mock.method(Date, "now", () => now);
  const { db } = workspace();
  for (const remind_at of ["2026-03-07 02:30", "2026-03-07T02:30:00-05:00"]) {
    now = Date.parse("2026-03-07T07:30Z");
    const { id } = await addReminder(db, zone, { title: "Gap", repeat_rule: "daily", remind_at });
    const gap = (await completeReminder(db, id, zone)).reminder;
    assert.equal(gap.remind_at, "2026-03-08T07:30:00.000Z");
    now = Date.parse(gap.remind_at);
    assert.equal((await completeReminder(db, id, zone)).reminder.remind_at, "2026-03-09T06:30:00.000Z");
  }
});

test("scheduler restores the intended clock and does not double-claim an occurrence", async (t) => {
  const { db, settings } = workspace();
  settings.user.timezone = zone;
  settings.notifications.enabled = true;
  const { id } = await addReminder(db, zone, { title: "Gap", repeat_rule: "daily", remind_at: "2026-03-07 02:30" });
  let sent = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, "https://api.telegram.org/botfixture/sendMessage");
    sent++;
    return Response.json({ ok: true });
  });
  const tick = (iso: string) =>
    tickNotificationsForUser(
      { TELEGRAM_BOT_TOKEN: "fixture" } as Env,
      db,
      { id: "fixture" } as User,
      "chat",
      settings,
      {},
      Date.parse(iso),
    );
  await tick("2026-03-07T07:30Z");
  await tick("2026-03-08T07:29Z");
  assert.equal(sent, 1);
  await tick("2026-03-08T07:30Z");
  assert.equal((await getReminder(db, id)).remind_at, "2026-03-08T07:30:00.000Z");
  await Promise.all([tick("2026-03-09T06:30Z"), tick("2026-03-09T06:30Z")]);
  assert.equal((await getReminder(db, id)).remind_at, "2026-03-09T06:30:00.000Z");
  assert.equal(sent, 3);
});

test("legacy scheduler remembers only the last known month-end and skips stale intervening dates", async (t) => {
  const { db, sql, settings } = workspace();
  settings.user.timezone = "UTC";
  settings.notifications.enabled = true;
  const { id } = await addReminder(db, "UTC", { ...monthly, remind_at: "2027-01-30 11:32" });
  sql.exec("DELETE FROM meta WHERE key LIKE 'reminder-anchor:%'; UPDATE reminders SET sent_at=remind_at");
  let sent = 0;
  t.mock.method(globalThis, "fetch", async () => {
    sent++;
    return Response.json({ ok: true });
  });
  const tick = (iso: string) =>
    tickNotificationsForUser(
      { TELEGRAM_BOT_TOKEN: "fixture" } as Env,
      db,
      { id: "fixture" } as User,
      "chat",
      settings,
      {},
      Date.parse(iso),
    );
  await tick("2027-02-28T11:32Z");
  await tick("2027-03-29T11:32Z");
  assert.equal((await getReminder(db, id)).remind_at, "2027-02-28T11:32:00.000Z");
  await tick("2027-03-30T11:32Z");
  assert.equal((await getReminder(db, id)).remind_at, "2027-03-30T11:32:00.000Z");
  assert.equal(sent, 2);
});

test("a fall-back fold is one observed occurrence even for an explicit earlier offset", async (t) => {
  const { db } = workspace();
  const tz = "Europe/Berlin";
  const { id, remind_at } = await addReminder(db, tz, {
    title: "Fold",
    repeat_rule: "daily",
    remind_at: "2026-10-25T02:30:00+02:00",
  });
  t.mock.method(Date, "now", () => Date.parse(remind_at));
  assert.equal(latestDueRecurringIso(remind_at, "daily", tz, Date.parse("2026-10-25T01:31Z")), null);
  assert.equal((await completeReminder(db, id, tz)).reminder.remind_at, "2026-10-26T01:30:00.000Z");
});

test("a legacy weekday completion returns to its original time after weekend snooze", async (t) => {
  const { db, sql } = workspace();
  const { id } = await addReminder(db, "UTC", {
    title: "Work",
    repeat_rule: "weekdays",
    remind_at: "2026-12-11 08:15",
  });
  sql.exec("DELETE FROM meta WHERE key LIKE 'reminder-anchor:%'");
  await snoozeReminder(db, id, "UTC", { remind_at: "2026-12-12 13:00" });
  t.mock.method(Date, "now", () => Date.parse("2026-12-13T22:00Z"));
  assert.equal((await completeReminder(db, id, "UTC")).reminder.remind_at, "2026-12-14T08:15:00.000Z");
});
