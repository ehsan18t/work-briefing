import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { b64url, seal } from "../src/crypto.ts";
import { Db, type Stmt } from "../src/db.ts";
import worker from "../src/index.ts";
import { migrations } from "../src/migrations.gen.ts";
import { workspace } from "./money_fixture.ts";

const start = Date.parse("2026-12-01T11:00:00Z");
const ids = Array.from({ length: 30 }, (_, i) => String(i).padStart(2, "0"));
const env = {
  APP_KEY: b64url(new Uint8Array(32)),
  CONTROL_DB_URL: "https://control.invalid",
  TELEGRAM_BOT_TOKEN: "fixture",
} as Env;

async function tick(minute: number) {
  const work: Promise<unknown>[] = [];
  await worker.scheduled({ scheduledTime: start + minute * 60_000 } as ScheduledController, env, {
    waitUntil: (p: Promise<unknown>) => work.push(p),
  } as unknown as ExecutionContext);
  await Promise.all(work);
}

function cohort(t: TestContext, broken?: string) {
  let turn = 0;
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => errors.push(args));
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw Error("Unexpected request");
  });
  const notify: string[] = [];
  const calendar: string[] = [];
  const refresh: string[] = [];
  const calls = t.mock.method(Db.prototype, "many", async function (this: Db, stmts: readonly Stmt[]) {
    const query = stmts[0]?.sql ?? "";
    if (query === "SELECT * FROM users") {
      const users = ids.map((id) => ({ id, db_url: `https://${id}.invalid` }));
      if (++turn % 2) users.reverse();
      return [users, ids.map((id) => ({ user_id: id, chat_id: id === broken ? null : id })), []];
    }
    const id = new URL(Reflect.get(this, "endpoint")).hostname.split(".")[0] ?? "";
    if (query.includes("FROM settings") && id === broken) throw Error("unavailable");
    if (query.includes("FROM reminders")) notify.push(id);
    if (query.includes("FROM google_connection")) calendar.push(id);
    if (query.includes("UPDATE runs")) refresh.push(id);
    return stmts.map(() => []);
  });
  return async (minute: number) => {
    const before = calls.mock.callCount();
    notify.length = calendar.length = refresh.length = 0;
    await tick(minute);
    assert.ok(calls.mock.callCount() - before <= 42);
    assert.equal(fetch.mock.callCount(), 0);
    for (const pass of [notify, calendar, refresh]) assert.equal(new Set(pass).size, pass.length);
    assert.ok(notify.length < ids.length);
    if (!broken) assert.deepEqual(errors, []);
    return { notify, calendar, refresh, errors };
  };
}

test("saturated lanes each rotate through 30 shuffled workspaces on their own cadence", async (t) => {
  const run = cohort(t);
  for (const [name, stride, offset] of [
    ["notify", 1, 0],
    ["calendar", 5, 2],
    ["refresh", 15, 0],
  ] as const) {
    const first = new Set<string>();
    for (let i = 0; i < ids.length; i++) {
      const minute = offset + i * stride;
      const lanes = await run(minute);
      assert.equal(lanes.calendar.length > 0, minute % 5 === 2);
      assert.equal(lanes.refresh.length > 0, minute % 15 === 0);
      const id = lanes[name][0];
      assert.ok(id);
      assert.equal(id, ids[Math.floor((start / 60_000 + minute) / stride) % ids.length]);
      first.add(id);
    }
    assert.deepEqual(first, new Set(ids));
  }
});

test("a null chat and failed calendar settings load do not block the next workspace", async (t) => {
  const pos = Math.floor(start / 300_000) % ids.length;
  const broken = ids[pos];
  assert.ok(broken);
  const lanes = await cohort(t, broken)(2);
  assert.ok(!lanes.notify.includes(broken));
  assert.equal(lanes.calendar[0], ids[(pos + 1) % ids.length]);
  assert.equal(lanes.errors.length, 1);
});

test("uncached refresh can dispatch a queued run and account for the morning without a second POST", async (t) => {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  t.mock.timers.enable({ apis: ["Date"], now: start });
  for (const m of migrations.control) for (const statement of m.statements) sql.exec(statement);
  const first = ids[Math.floor(start / 900_000) % ids.length];
  assert.ok(first);
  settings.user.morning_hour = 0;
  sql.prepare("UPDATE settings SET data_json=?").run(JSON.stringify(settings));
  seedUsers(sql, first);
  sql
    .prepare("INSERT INTO runners(user_id,repo,token_enc,status) VALUES (?,'fixture/demo',?,'reconnect')")
    .run(first, await seal(env.APP_KEY, `dispatch:${first}`, "fixture"));
  sql
    .prepare("INSERT INTO runs(id,trigger,state,created_at) VALUES ('queued','web','queued',?)")
    .run(new Date(start).toISOString());
  const calls = t.mock.method(Db.prototype, "many", db.many);
  const post = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  const errors = t.mock.method(console, "error", () => {});
  await tick(0);
  assert.equal(errors.mock.callCount(), 0);
  assert.ok(calls.mock.callCount() + post.mock.callCount() <= 42);
  assert.equal(post.mock.callCount(), 1);
  assert.equal(sql.prepare("SELECT state FROM runs").get()?.state, "dispatched");
  assert.equal(
    sql.prepare("SELECT last_scheduled_day FROM users WHERE id=?").get(first)?.last_scheduled_day,
    "2026-12-01",
  );
});

function seedUsers(sql: ReturnType<typeof workspace>["sql"], unlinked?: string) {
  for (const id of ids) {
    sql
      .prepare("INSERT INTO users(id,email,db_name,db_url,created_at) VALUES (?,?,?,?,'now')")
      .run(id, `${id}@example.invalid`, id, `https://${id}.invalid`);
    if (id !== unlinked)
      sql
        .prepare("INSERT INTO telegram_links(chat_id,user_id,telegram_user_id,linked_at) VALUES (?,?,?,'now')")
        .run(id, id, id);
  }
}
test("calendar has room for an uncached lookup, change alert and commit after a saturated notification pass", async (t) => {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  for (const m of migrations.control) for (const s of m.statements) sql.exec(s);
  seedUsers(sql);
  // At :12 the notification pass begins with 12 and calendar with 08.
  const first = ids[Math.floor((start + 12 * 60_000) / 300_000) % ids.length];
  assert.ok(first);
  sql
    .prepare("UPDATE google_connection SET status='connected', scopes='calendar', refresh_token_enc=?")
    .run(await seal(env.APP_KEY, `google:${first}`, "fixture"));
  sql
    .prepare(
      "INSERT INTO raw_items(source_key,source_type,container,item_timestamp,modified_token,payload_json,fetched_at) VALUES ('calendar:primary:old','calendar','primary','2020-01-01','old','{}','2020-01-01')",
    )
    .run();
  const reads = t.mock.method(Db.prototype, "many", db.many);
  const commits = t.mock.method(Db.prototype, "tx", db.tx);
  const calls = t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "fixture" });
    if (url.includes("googleapis.com"))
      return Response.json({
        items: [
          {
            id: "new",
            summary: "Meeting",
            start: { dateTime: "2026-12-01T12:00:00Z" },
            end: { dateTime: "2026-12-01T12:30:00Z" },
          },
        ],
      });
    if (url.includes("api.telegram.org")) return Response.json({ ok: true });
    throw Error("Unexpected request");
  });
  const errors = t.mock.method(console, "error", () => {});
  await tick(12);
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(calls.mock.callCount(), 3);
  assert.equal(commits.mock.callCount(), 1);
  assert.ok(reads.mock.callCount() + commits.mock.callCount() + calls.mock.callCount() <= 42);
  assert.ok(sql.prepare("SELECT 1 FROM raw_items WHERE source_key='calendar:primary:new'").get());
});
