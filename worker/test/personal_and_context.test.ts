import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { getContext, parseMeetingYaml, searchMeetings } from "../src/context.ts";
import { type Db, DbError, type Row, type Stmt } from "../src/db.ts";
import { migrations } from "../src/migrations.gen.ts";
import { addPersonalNote, deletePersonalNote, editPersonalNote, listPersonalNotes } from "../src/personal_notes.ts";
import { DEFAULTS } from "../src/settings.ts";
import { addTask, bulkReschedule, editTask, nextRecurrenceDate, search, setStatus } from "../src/tasks.ts";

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

test("personal tasks support checklists, safe append/toggle, and scope filtering", async () => {
  const { db } = workspace();
  await addTask(db, { title: "Review PR #42", scope: "work", priority: "high" }, "web");
  const meds = await addTask(
    db,
    {
      title: "Buy medicines",
      scope: "personal",
      priority: "high",
      due_date: "2026-12-11",
      checklist_items: ["Paracetamol", "Vitamin D"],
    },
    "bot",
  );
  assert.equal(meds.scope, "personal");
  assert.equal(meds.project, "Personal");
  assert.deepEqual(meds.checklist, { done: 0, total: 2 });

  const appended = await editTask(
    db,
    meds.id,
    {
      revision: meds.revision,
      add_checklist_items: ["Vitamin D", "Zinc"],
      toggle_checklist_items: [{ item: "paracetamol", checked: true }],
      append_notes: "Pharmacy near home",
    },
    "bot",
  );
  assert.deepEqual(appended.checklist, { done: 1, total: 3 });
  assert.ok(appended.notes.includes("- [x] Paracetamol"));
  assert.ok(appended.notes.includes("- [ ] Zinc"));
  assert.ok(appended.notes.includes("Pharmacy near home"));

  const personalOnly = await search(db, DEFAULTS, { scope: "personal" });
  assert.deepEqual(
    personalOnly.tasks.map((t) => t.id),
    [meds.id],
  );
  const workOnly = await search(db, DEFAULTS, { scope: "work" });
  assert.equal(workOnly.tasks.length, 1);
  assert.equal(workOnly.tasks[0]?.title, "Review PR #42");
});

test("recurring task advances date and resets checklist on complete, but cancels on drop", async () => {
  assert.equal(nextRecurrenceDate("2026-12-11", "weekdays", "2026-12-11"), "2026-12-14");
  assert.equal(nextRecurrenceDate("2026-01-31", "monthly", "2026-01-31"), "2026-02-28");

  const { db } = workspace();
  const bill = await addTask(
    db,
    {
      title: "Pay internet bill",
      scope: "personal",
      due_date: "2026-12-10",
      repeat_rule: "weekly",
      checklist_items: ["Download receipt", "Pay via app"],
    },
    "web",
  );
  const ticked = await editTask(
    db,
    bill.id,
    { revision: bill.revision, toggle_checklist_items: [{ item: 0, checked: true }] },
    "web",
  );
  assert.equal(ticked.checklist.done, 1);

  const next = await setStatus(db, bill.id, ticked.revision, "complete", "web", undefined, "UTC");
  assert.equal(next.status, "open");
  assert.equal(next.checklist.done, 0);
  assert.equal(next.checklist.total, 2);
  assert.ok(next.due_date && next.due_date > "2026-12-10");

  const dropped = await setStatus(db, bill.id, next.revision, "drop", "web", undefined, "UTC");
  assert.equal(dropped.status, "cancelled");
});

test("bulkReschedule moves eligible today tasks while keeping urgent items", async () => {
  const { db } = workspace();
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

  const normal = await addTask(db, { title: "Clean up docs", planned_date: today, priority: "medium" }, "web");
  const urgent = await addTask(db, { title: "Fix prod outage", planned_date: today, priority: "urgent" }, "web");

  const res = await bulkReschedule(db, DEFAULTS, { to_date: tomorrow, max_priority: "medium" }, "bot");
  assert.equal(res.count, 1);
  assert.equal(res.moved[0]?.id, normal.id);
  assert.equal(res.moved[0]?.planned_date, tomorrow);
  assert.notEqual(res.moved[0]?.id, urgent.id);
});

test("personal notes support pinned lists, checklists, search, and deletion", async () => {
  const { db } = workspace();
  const note = await addPersonalNote(db, {
    title: "Medicines to buy",
    items: ["Napa", "Vitamin D"],
    pinned: true,
  });
  assert.equal(note.id, "P-001");
  assert.equal(note.pinned, true);
  assert.deepEqual(note.checklist, { done: 0, total: 2 });

  const updated = await editPersonalNote(db, note.id, {
    add_items: ["Eye drops"],
    toggle_items: [{ item: "Napa", checked: true }],
  });
  assert.deepEqual(updated.checklist, { done: 1, total: 3 });

  const found = await listPersonalNotes(db, { q: "vitamin" });
  assert.equal(found.length, 1);
  assert.equal(found[0]?.id, note.id);

  await deletePersonalNote(db, note.id);
  assert.equal((await listPersonalNotes(db)).length, 0);
});

test("context and meeting memory parse decisions, promises, and related tasks", async () => {
  const { db, sql } = workspace();
  const sampleYaml = [
    "file_id: doc-alpha-1",
    'meeting_title: "Alpha standup"',
    "meeting_date: '2026-12-08'",
    "summary: Aligned on December release priorities and Billing pricing.",
    "decisions:",
    "- Separate Billing pricing flows for existing vs new accounts.",
    "my_action_items:",
    "- task: Prepare ticketing WIP demo",
    "  requester: Alex Rivera",
    "  due: '2026-12-11'",
    "  quote: 'Jordan: I will prepare the demo for Friday'",
    "waiting_on_others:",
    "- owner: Alex Rivera",
    "  item: Review the ticketing PRD",
    "  due: '2026-12-10'",
    "open_questions:",
    "- How to version Billing pricing?",
  ].join("\n");

  const parsed = parseMeetingYaml("doc-alpha-1", "Fallback", "2026-12-08T10:00:00Z", sampleYaml);
  assert.equal(parsed.decisions.length, 1);
  assert.equal(parsed.my_action_items[0]?.requester, "Alex Rivera");
  assert.equal(parsed.waiting_on_others[0]?.owner, "Alex Rivera");

  sql
    .prepare(
      `INSERT INTO transcripts (file_id, title, modified_time, raw_markdown, extracted_yaml, status, updated_at)
       VALUES (?, ?, ?, ?, ?, 'bundled', ?)`,
    )
    .run("doc-alpha-1", "Alpha standup", "2026-12-08T10:00:00Z", "raw", sampleYaml, "2026-12-08T10:00:00Z");

  await addTask(db, { title: "Prepare ticketing demo for Alex", project: "ALP", priority: "high" }, "web");

  const meetings = await searchMeetings(db, { q: "Billing" });
  assert.equal(meetings.length, 1);
  assert.equal(meetings[0]?.file_id, "doc-alpha-1");

  const ctx = await getContext(db, DEFAULTS, { query: "Alex" });
  assert.equal(ctx.open_tasks.length, 1);
  assert.equal(ctx.meetings.length, 1);
});
