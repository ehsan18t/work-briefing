import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Db, Row, Stmt } from "../src/db.ts";
import { migrations } from "../src/migrations.gen.ts";
import { DEFAULTS } from "../src/settings.ts";
import { search } from "../src/tasks.ts";

// The Worker's search against a local SQLite workspace with the real migrations and trigram index.
function workspace(): { db: Db; sql: DatabaseSync } {
  const sql = new DatabaseSync(":memory:");
  for (const m of migrations.workspace) for (const s of m.statements) sql.exec(s);
  const all = (q: string, args: readonly unknown[] = []) =>
    sql.prepare(q).all(...(args as (string | number | null)[])) as Row[];
  const db = {
    all: async (q: string, args?: readonly unknown[]) => all(q, args),
    one: async (q: string, args?: readonly unknown[]) => all(q, args)[0],
    many: async (stmts: readonly Stmt[]) => stmts.map((s) => all(s.sql, s.args)),
  } as unknown as Db;
  return { db, sql };
}

function add(sql: DatabaseSync, id: string, title: string, extra: Record<string, string> = {}) {
  const row: Record<string, string> = {
    id,
    title,
    notes: "",
    project: "General",
    status: "open",
    created_at: "2026-11-01T09:00:00Z",
    updated_at: "2026-11-01T09:00:00Z",
    last_activity: "2026-11-01T09:00:00Z",
    ...extra,
  };
  const cols = Object.keys(row);
  sql
    .prepare(`INSERT INTO tasks (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
    .run(...Object.values(row));
}

const ids = async (db: Db, opts: Parameters<typeof search>[2]) =>
  (await search(db, DEFAULTS, opts)).tasks.map((t) => t.id);

test("finds old tasks beyond any recency window, with typos", async () => {
  const { db, sql } = workspace();
  for (let i = 1; i <= 1500; i++) add(sql, `T-${String(i).padStart(3, "0")}`, `Routine follow-up number ${i}`);
  add(sql, "T-1501", "Renew the vendor certificate", { last_activity: "2025-01-05T09:00:00Z", status: "completed" });
  assert.deepEqual(await ids(db, { q: "vendr certficate", status: "all" }), ["T-1501"]);
});

test("words deep in long notes are found", async () => {
  const { db, sql } = workspace();
  add(sql, "T-001", "Weekly sync", { notes: `${"filler text ".repeat(400)}mention of kubernetes upgrade` });
  add(sql, "T-002", "Something else");
  assert.deepEqual(await ids(db, { q: "kubernetes" }), ["T-001"]);
});

test("short words, IDs and accents", async () => {
  const { db, sql } = workspace();
  add(sql, "T-012", "UI polish for the café page");
  add(sql, "T-013", "Backend cleanup");
  assert.deepEqual(await ids(db, { q: "ui" }), ["T-012"]);
  assert.deepEqual(await ids(db, { q: "t12" }), ["T-012"]);
  assert.deepEqual(await ids(db, { q: "cafe" }), ["T-012"]);
});

test("since, until and status filter by last activity", async () => {
  const { db, sql } = workspace();
  add(sql, "T-001", "Budget review", { last_activity: "2026-10-01T09:00:00Z", updated_at: "2026-10-01T09:00:00Z" });
  add(sql, "T-002", "Budget draft", { last_activity: "2026-12-01T09:00:00Z", updated_at: "2026-12-01T09:00:00Z" });
  add(sql, "T-003", "Budget sign-off", {
    status: "completed",
    last_activity: "2026-12-02T09:00:00Z",
    updated_at: "2026-12-02T09:00:00Z",
  });
  assert.deepEqual(await ids(db, { q: "budget", since: "2026-11-15" }), ["T-002"]);
  assert.deepEqual((await ids(db, { q: "budget", status: "all", since: "2026-11-15" })).sort(), ["T-002", "T-003"]);
  assert.deepEqual(await ids(db, { q: "budget", until: "2026-11-15" }), ["T-001"]);
  assert.deepEqual(await ids(db, { status: "all", since: "2026-11-15" }), ["T-003", "T-002"]);
  await assert.rejects(search(db, DEFAULTS, { since: "last week" }), /since must be a date/);
});

test("pages through every match with the cursor", async () => {
  const { db, sql } = workspace();
  for (let i = 1; i <= 25; i++) add(sql, `T-${String(i).padStart(3, "0")}`, `Invoice ${i} for the client`);
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await search(db, DEFAULTS, { q: "invoice", limit: 10, cursor });
    seen.push(...page.tasks.map((t) => t.id));
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen).size, 25);
  const listed: string[] = [];
  cursor = undefined;
  do {
    const page = await search(db, DEFAULTS, { limit: 10, cursor });
    listed.push(...page.tasks.map((t) => t.id));
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  assert.equal(new Set(listed).size, 25);
});

test("edits on the website keep the index current", async () => {
  const { db, sql } = workspace();
  add(sql, "T-001", "Draft the proposal");
  sql.prepare("UPDATE tasks SET title = 'Draft the roadmap' WHERE id = 'T-001'").run();
  assert.deepEqual(await ids(db, { q: "proposal" }), []);
  assert.deepEqual(await ids(db, { q: "roadmap" }), ["T-001"]);
});
