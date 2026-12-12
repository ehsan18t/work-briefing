import assert from "node:assert/strict";
import { test } from "node:test";
import { brief, search } from "../src/tasks.ts";
import { createSession, userBySession } from "../src/users.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

const boundary = "2026-12-01T00:00:00.000Z";
const offset = "2026-12-01T00:00:00+00:00";
const before = "2026-11-30T23:59:59.999Z";
const after = "2026-12-01T00:00:00.001Z";
const at = Date.parse(boundary);
const day = 86_400_000;

test("REST and MCP use inclusive since and exclusive until for plain, fuzzy and ID search", async (t) => {
  const { sql, db } = workspace();
  t.after(() => sql.close());
  const { request, session, rpc } = await moneyWorker(t, db, sql);
  const add = sql.prepare(`INSERT INTO tasks(id,title,created_at,updated_at,last_activity)
    VALUES (?, 'Budget review', ?, ?, ?)`);
  add.run("T-001", before, before, offset);
  add.run("T-002", before, boundary, "2026-12-01T05:59:59+06:00");
  add.run("T-003", before, after, before);
  add.run("T-004", before, before, before);
  add.run("T-005", before, before, "2026-11-30T19:00:00-05:00");
  for (const transport of ["REST", "MCP"]) {
    async function page(q: string, args: Record<string, string>) {
      if (transport === "MCP") return rpc("search_tasks", { ...args, query: q, limit: 2 });
      const params = new URLSearchParams({ q, ...args, limit: "2" });
      const res = await request(
        new Request(`https://app.invalid/api/tasks?${params}`, {
          headers: { Cookie: `wb_session=${session}` },
        }),
      );
      assert.equal(res.status, 200);
      return res.json();
    }
    const ids = (p: { tasks: { id: string }[] }) => p.tasks.map((row) => row.id);
    for (const q of ["", "budgt", "bu"]) {
      const first = await page(q, { since: boundary, until: after });
      assert.deepEqual(ids(first), ["T-001", "T-002"]);
      assert.ok(first.next_cursor);
      const last = await page(q, { since: offset, until: after, cursor: first.next_cursor });
      assert.deepEqual(ids(last), ["T-005"]);
      assert.equal(last.next_cursor, null);
      assert.deepEqual(ids(await page(q, { until: boundary })), ["T-004"]);
    }
    assert.deepEqual(ids(await page("T-001", { since: boundary })), ["T-001"]);
    assert.deepEqual(ids(await page("T-001", { until: boundary })), []);
    assert.deepEqual(ids(await page("", { since: after })), ["T-003"]);
  }
});

test("closure windows check completed_at independently of later activity", async (t) => {
  const { sql, db, settings } = workspace();
  t.after(() => sql.close());
  const add = sql.prepare(`INSERT INTO tasks(id,title,status,created_at,updated_at,completed_at)
    VALUES (?, 'Budget', 'completed', ?, ?, ?)`);
  add.run("T-001", before, after, offset);
  add.run("T-002", before, before, "2026-11-30T19:00:00-05:00");
  add.run("T-003", before, after, "2026-11-31T00:00:00Z");
  const { tasks } = await search(db, settings, {
    status: "closed",
    closedBetween: [boundary, boundary],
    since: boundary,
  });
  assert.deepEqual(
    tasks.map((row) => row.id),
    ["T-001", "T-002"],
  );
});

test("brief counts equivalent closures per scope and applies FYI and closed-note cutoffs", async (t) => {
  const { sql, db, settings } = workspace();
  t.after(() => sql.close());
  t.mock.timers.enable({ apis: ["Date"], now: at + day });
  const { rpc } = await moneyWorker(t, db, sql);
  const add = sql.prepare(`INSERT INTO tasks(id,title,status,scope,created_at,updated_at,completed_at)
    VALUES (?, 'Budget', 'completed', ?, ?, ?, ?)`);
  add.run("T-001", "work", before, offset, offset);
  add.run("T-002", "personal", before, after, after);
  add.run("T-003", "work", before, before, before);
  for (const [scope, count] of [
    ["work", 1],
    ["personal", 1],
    ["all", 2],
  ]) {
    assert.equal((await rpc("get_brief", { scope })).counts.closed_today, count);
  }
  settings.ranking.fyi_days = 30;
  const note = sql.prepare("INSERT INTO notes(id,title,type,first_seen,closed_at) VALUES (?, 'Example', ?, ?, ?)");
  for (const [id, time] of [
    ["a", offset],
    ["b", before],
    ["c", after],
    ["d", "2026-11-30T19:00:00-05:00"],
  ] as const) {
    note.run(id, "announcement", time, null);
    note.run(`closed-${id}`, "waiting", before, time);
  }
  note.run("old", "info", before, null);
  const result = await brief(db, settings, at + 30 * day);
  assert.deepEqual(
    result.notes.announcement.map((row) => row.id),
    ["c", "a", "d"],
  );
  assert.deepEqual(
    result.notes.info.map((row) => row.id),
    ["old"],
  );
  assert.deepEqual(
    result.closed_notes.map((row) => row.id),
    ["closed-c", "closed-a", "closed-d"],
  );
});

test("calendar retrieval includes both endpoints before filtering event payloads", async (t) => {
  const { sql, db, settings } = workspace();
  t.after(() => sql.close());
  const add =
    sql.prepare(`INSERT INTO raw_items(source_key,source_type,item_timestamp,modified_token,payload_json,fetched_at)
    VALUES (?, 'calendar', ?, '', ?, ?)`);
  const payload = JSON.stringify({ start: "2026-12-02T01:00:00Z" });
  add.run("early", before, payload, boundary);
  add.run("start", offset, payload, boundary);
  add.run("previous-day", "2026-11-30T12:00:00-12:00", payload, boundary);
  add.run("end", "2026-12-07T06:00:00+06:00", payload, boundary);
  add.run("late", "2026-12-07T00:00:00.001Z", payload, boundary);
  const batch = t.mock.method(db, "many");
  const result = await brief(db, settings, at + day);
  assert.deepEqual(result.upcoming_meetings.map((row) => row.id).sort(), ["end", "previous-day", "start"]);

  const calendar = batch.mock.calls[0]?.arguments[0].find((stmt) => stmt.sql.includes("FROM raw_items"));
  assert.ok(calendar);
  const plan = sql.prepare(`EXPLAIN QUERY PLAN ${calendar.sql}`).all(...(calendar.args ?? []));
  assert.match(plan.map((row) => row.detail).join(" "), /idx_raw_type_time .*item_timestamp>\? AND item_timestamp<\?/);
});

test("session expiry and cleanup compare the exact current instant", async (t) => {
  const { sql, db } = workspace();
  t.after(() => sql.close());
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const { session } = await moneyWorker(t, db, sql);
  const env = { CONTROL_DB_URL: "https://control.invalid", TURSO_GROUP_TOKEN: "fixture" } as Env;
  const expire = sql.prepare("UPDATE sessions SET expires_at=?");
  for (const time of [before, offset, boundary, "2026-12-01T06:00:00+06:00", after]) {
    expire.run(time);
    assert.equal(Boolean(await userBySession(env, session)), time === after);
  }
  t.mock.timers.tick(1);
  assert.equal(await userBySession(env, session), null);
  await createSession(env, "owner");
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n, 2);
  t.mock.timers.tick(1);
  await createSession(env, "owner");
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n, 2);
});
