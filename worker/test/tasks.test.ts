import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Db, DbError, type Row, type Stmt } from "../src/db.ts";
import { HttpError } from "../src/http.ts";
import { migrations } from "../src/migrations.gen.ts";
import { DEFAULTS } from "../src/settings.ts";
import { addTask, editTask, loadSettings, setStatus } from "../src/tasks.ts";

// In-memory SQLite workspace implementing the same Db.tx guard semantics as Turso Hrana.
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

test("simultaneous adds with the same op_id return the same task", async () => {
  const { db, sql } = workspace();
  const [a, b] = await Promise.all([
    addTask(db, { title: "Renew certificate", op_id: "op-dup-1" }, "bot"),
    addTask(db, { title: "Renew certificate", op_id: "op-dup-1" }, "bot"),
  ]);
  assert.equal(a.id, b.id);
  const count = sql.prepare("SELECT count(*) AS n FROM tasks").get() as { n: number };
  assert.equal(count.n, 1);

  // Also cover the case where the second call picked a different ID and hits operations.op_id UNIQUE.
  const first = await addTask(db, { title: "Follow up", op_id: "op-dup-2" }, "bot");
  let skippedFirstLookup = false;
  const racingDb = {
    ...db,
    one: async (q: string, args?: readonly unknown[]) => {
      if (!skippedFirstLookup && q.includes("FROM operations")) {
        skippedFirstLookup = true;
        return undefined;
      }
      return db.one(q, args);
    },
  } as unknown as Db;
  const second = await addTask(racingDb, { title: "Follow up", op_id: "op-dup-2" }, "bot");
  assert.equal(second.id, first.id);
  const countAfter = sql.prepare("SELECT count(*) AS n FROM tasks").get() as { n: number };
  assert.equal(countAfter.n, 2);
});

test("stale complete and reopen return 409 with the latest task", async () => {
  const { db } = workspace();
  const created = await addTask(db, { title: "Ship release" }, "web");
  assert.equal(created.revision, 1);

  const done = await setStatus(db, created.id, 1, "complete", "web");
  assert.equal(done.revision, 2);

  await assert.rejects(setStatus(db, created.id, 1, "complete", "bot"), (err: unknown) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 409);
    assert.equal(err.code, "conflict");
    const task = err.body?.task as { revision: number; status: string };
    assert.equal(task.revision, 2);
    assert.equal(task.status, "completed");
    return true;
  });

  // Current revision on an already-closed task still returns 422.
  await assert.rejects(
    setStatus(db, created.id, 2, "complete", "bot"),
    (err: unknown) => err instanceof HttpError && err.status === 422,
  );

  const reopened = await setStatus(db, created.id, 2, "reopen", "web");
  assert.equal(reopened.revision, 3);

  await assert.rejects(setStatus(db, created.id, 2, "reopen", "bot"), (err: unknown) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 409);
    const task = err.body?.task as { revision: number; status: string };
    assert.equal(task.revision, 3);
    assert.equal(task.status, "open");
    return true;
  });
});

test("impossible calendar dates are rejected on add and edit", async () => {
  const { db } = workspace();
  for (const bad of ["2026-02-31", "2026-04-31", "2026-02-29", "2026-13-01"]) {
    await assert.rejects(
      addTask(db, { title: "Bad due", due_date: bad }, "web"),
      (err: unknown) => err instanceof HttpError && err.status === 422,
      `add due_date ${bad}`,
    );
    await assert.rejects(
      addTask(db, { title: "Bad plan", planned_date: bad }, "web"),
      (err: unknown) => err instanceof HttpError && err.status === 422,
      `add planned_date ${bad}`,
    );
  }

  const leap = await addTask(db, { title: "Leap day", due_date: "2024-02-29", planned_date: "2024-02-29" }, "web");
  assert.equal(leap.due_date, "2024-02-29");
  assert.equal(leap.planned_date, "2024-02-29");

  for (const bad of ["2026-02-31", "2026-04-31", "2026-02-29", "2026-13-01"]) {
    await assert.rejects(
      editTask(db, leap.id, { revision: leap.revision, due_date: bad }, "web"),
      (err: unknown) => err instanceof HttpError && err.status === 422,
      `edit due_date ${bad}`,
    );
    await assert.rejects(
      editTask(db, leap.id, { revision: leap.revision, planned_date: bad }, "web"),
      (err: unknown) => err instanceof HttpError && err.status === 422,
      `edit planned_date ${bad}`,
    );
  }

  const edited = await editTask(db, leap.id, { revision: leap.revision, due_date: "2024-02-29" }, "web");
  assert.equal(edited.due_date, "2024-02-29");
});

test("loadSettings drops obsolete keys, keeps custom values, and flags unreadable rows", async () => {
  const { db, sql } = workspace();
  sql
    .prepare("INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 3, ?, 'x')")
    .run(JSON.stringify({ obsolete_section: 1, user: { timezone: "Asia/Dhaka", removed_key: "old" } }));

  const loaded = await loadSettings(db);
  assert.equal(loaded.version, 3);
  assert.equal(loaded.settings.user.timezone, "Asia/Dhaka");

  // Genuinely invalid stored settings fall back to the defaults, flagged, with the real version,
  // so the app keeps working and the Settings page warns before anything is saved over them.
  sql
    .prepare("UPDATE settings SET data_json = ? WHERE id = 1")
    .run(JSON.stringify({ user: { timezone: "Mars/Base" } }));
  const broken = await loadSettings(db);
  assert.equal(broken.version, 3);
  assert.equal(broken.settings.user.timezone, DEFAULTS.user.timezone);
  assert.match(broken.invalid ?? "", /Mars\/Base/);
  sql.prepare("UPDATE settings SET data_json = ? WHERE id = 1").run("{not json");
  assert.ok((await loadSettings(db)).invalid);
});
