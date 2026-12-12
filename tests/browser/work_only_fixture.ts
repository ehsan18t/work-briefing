// A private stdin/stdout bridge, not an HTTP server. All API data and mutations go
// through the production Worker.fetch with the existing isolated SQLite session.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { mock } from "node:test";
import { moneyWorker, workspace } from "../../worker/test/money_fixture.ts";

const { db, sql } = workspace();
const { request, session } = await moneyWorker({ mock }, db, sql); // outbound fetch throws
const marker = "OrchidFixture";
const origin = "http://127.0.0.1:18754";
async function dispatch(method: string, path: string, data?: object, account?: string) {
  const url = new URL(path, origin);
  assert.equal(url.origin, origin);
  assert.ok(url.pathname.startsWith("/api/"));
  const reply = await request(new Request(url, {
    method,
    headers: { Cookie: `wb_session=${session}`, "Content-Type": "application/json",
      "X-Requested-With": "briefing", ...(account ? { "X-Briefing-Account": account } : {}) },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  }));
  return { status: reply.status, body: await reply.json() };
}
async function seed(method: string, path: string, data?: object) {
  const { status, body } = await dispatch(method, path, data);
  assert.ok(status >= 200 && status < 300, JSON.stringify(body));
  return body;
}
const task = async (title: string, scope = "work", notes = "") =>
  (await seed("POST", "/api/tasks", { title, scope, notes, priority: "urgent" })).task;
const older = await task("Archive paperboard design");
await task("Polish staging checklist");
const work = await task(`${marker} former label`, "work", "Workshop outline\n- [ ] Review draft");
await seed("PATCH", `/api/tasks/${work.id}`, { revision: work.revision, title: "Studio design review" });
const personal = await task(`${marker} errand`, "personal", `${marker} task notes`);
const closed = await task("Approved studio work");
await seed("POST", `/api/tasks/${closed.id}/complete`, { revision: closed.revision });
const closedPersonal = await task(`${marker} closed`, "personal");
await seed("POST", `/api/tasks/${closedPersonal.id}/complete`, { revision: closedPersonal.revision });
await seed("POST", "/api/personal-notes", { title: `${marker} list`, body: `${marker} list body`, pinned: true });
const now = new Date().toISOString();
const later = new Date(Date.now() + 86_400_000).toISOString();
await seed("POST", "/api/reminders", { title: `${marker} reminder`, remind_at: later });
sql.prepare("UPDATE users SET name=? WHERE id='owner'").run(`${marker} profile`);
sql.prepare("INSERT INTO notes(id,type,title,first_seen) VALUES ('F-001','info',?,?)").run(`${marker} FYI`, now);
sql.prepare("INSERT INTO runs(id,trigger,state,created_at,problem,sources_json) VALUES ('run-qa','manual','partial',?,?,?)")
  .run(now, `${marker} run summary`, JSON.stringify({ calendar: { state: "error", detail: `${marker} source detail` } }));
const raw = sql.prepare("INSERT INTO raw_items(source_key,source_type,item_timestamp,payload_json,fetched_at,modified_token) VALUES (?,?,?,?,?,'1')");
raw.run("calendar:qa", "calendar", later, JSON.stringify({ title: `${marker} agenda`, start: later }), now);
raw.run("gmail:qa", "gmail", now, JSON.stringify({ title: `${marker} evidence`, body: `${marker} excerpt` }), now);
sql.prepare("UPDATE tasks SET sources_json=? WHERE id=?").run(JSON.stringify(["gmail:qa"]), work.id);
sql.prepare("UPDATE tasks SET created_at='2000-01-01',last_activity='2000-01-01',updated_at='2000-01-01' WHERE id=?").run(older.id);

const mixed = await seed("GET", "/api/brief");
const current = await seed("GET", `/api/tasks/${work.id}`);
assert.ok(Object.values(mixed.tiers).flat().some((t) => t.scope === "personal"));
assert.ok(mixed.upcoming_meetings.some((m) => m.title.includes(marker)));
assert.ok(current.evidence.some((e) => e.title.includes(marker)));
assert.ok(current.history.some((h) => JSON.stringify(h.changes).includes(marker)));
const workPage = await seed("GET", "/api/tasks?scope=work&status=active&limit=2");
assert.ok(workPage.next_cursor && workPage.tasks.every((t) => t.scope === "work"));
console.log(JSON.stringify({ origin, work: work.id, personal: personal.id, marker }));
for await (const line of createInterface({ input: process.stdin })) {
  const { path, method, data, account } = JSON.parse(line);
  try {
    console.log(JSON.stringify(await dispatch(method, path, data, account)));
  } catch (error) {
    console.log(JSON.stringify({ error: String(error) }));
  }
}
