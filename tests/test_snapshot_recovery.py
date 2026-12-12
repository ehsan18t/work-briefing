"""Offline recovery gates. SQLite replaces only the hosted service, not the CLI or checkpointer."""
from __future__ import annotations

import io
import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from jobs import manual, refresh, snapshot
from jobs.hrana import DatabaseError, GuardFailed
from test_hosted import FakeHrana, add_task, workspace


def local_sql(path, sql, params=()):
    with closing(sqlite3.connect(path)) as db, db:
        return db.execute(sql, params).fetchall()


def note(db, note_id, title):
    db.execute("INSERT INTO notes(id, type, title, first_seen) VALUES (?, 'info', ?, 'now')", (note_id, title))


def log(db, text):
    db.execute("INSERT INTO patch_logs(applied_at, backup_path, patch_yaml, summary_json) "
               "VALUES ('now', '', ?, '{}')", (text,))


class Recovery(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.remote = workspace(self.root)
        self.addCleanup(self.remote.conn.close)
        self.remote.execute("INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 1, '{}', 'now')")
        self.platform = Mock()
        self.platform.group_db.return_value = self.remote
        ctl = Mock()
        ctl.execute.return_value = [{"db_url": "https://workspace.invalid"}]
        self.enterContext(patch.object(manual, "Platform", return_value=self.platform))
        self.enterContext(patch.object(manual, "control", return_value=ctl))

    def cli(self, folder, *args):
        folder = self.root / folder
        folder.mkdir(exist_ok=True)
        before = Path.cwd()
        try:
            os.chdir(folder)
            out = io.StringIO()
            with patch("sys.argv", ["jobs.manual", *args]), redirect_stdout(out):
                manual.main()
            return out.getvalue()
        finally:
            os.chdir(before)

    def pull(self, folder="a"):
        self.cli(folder, "pull", "owner@example.invalid")
        return self.root / folder / "manual" / "local.db"

    def rows(self, sql):
        return [tuple(row.values()) for row in self.remote.execute(sql)]

    def legacy_run(self, write=lambda: None):
        # A pre-receipt hosted job still uses the normal claim/finish protocol.
        run, gen = refresh.claim(self.remote, "", False)
        write()
        refresh.finish(self.remote, run, gen, "succeeded", "", {}, {})

    def test_finished_legacy_refresh_invalidates_manual_pull_before_any_write(self):
        local = self.pull()
        with closing(sqlite3.connect(local)) as db, db:
            add_task(db, "T-001", "Manual task")
            note(db, "I-001", "Manual note")
            log(db, "manual audit")
        def hosted():
            note(self.remote, "I-001", "Hosted note")
            log(self.remote, "hosted audit")
        self.legacy_run(hosted)
        with self.assertRaisesRegex(SystemExit, "intervened.*Keep your manual/"):
            self.cli("a", "push")
        self.assertEqual(self.rows("SELECT id,title FROM notes"), [("I-001", "Hosted note")])
        self.assertEqual(self.rows("SELECT id,patch_yaml FROM patch_logs"), [(1, "hosted audit")])
        self.assertEqual(self.rows("SELECT id FROM tasks"), [])
        self.assertEqual(local_sql(local, "SELECT title FROM tasks"), [("Manual task",)])

    def test_intervening_run_during_paged_pull_keeps_previous_copy(self):
        local = self.pull()
        local_sql(local, "INSERT INTO details VALUES ('ref', 'Old private work', 'T-001')")
        original = self.remote.execute
        def read(sql, args=()):
            rows = original(sql, args)
            if 'FROM "tasks" WHERE rowid' in sql:
                self.legacy_run()
            return rows
        with patch.object(self.remote, "execute", read), self.assertRaisesRegex(SystemExit, "intervened"):
            self.cli("a", "pull", "owner@example.invalid", "--force")
        self.assertEqual(local_sql(local, "SELECT text FROM details"), [("Old private work",)])

    def test_manual_meeting_fit_and_partial_receipt_survive_lost_push_ack(self):
        from core import extract, groups
        from core.db import WorkspaceDB
        from jobs.settings import build_config

        statements = [f"Decision {i} " + "more detail " * 70 + "ends here" for i in range(8)]
        self.remote.execute(
            "INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,extracted_yaml,status,updated_at) "
            "VALUES ('F','Planning','2026-12-01T10:00:00Z','raw',?,'extracted','now')",
            (json.dumps({"summary": "Start", "decisions": statements}),),
        )
        local = self.pull()
        wdb, cfg = WorkspaceDB(local, self.root / "backups"), build_config({}, local.parent)
        group, = groups.build_groups(wdb)
        full = extract.build_prompt(wdb, cfg, "B-test", [group])[0]
        bare = extract.build_prompt(wdb, cfg, "B-test", [])[0]
        limit = (groups.estimate_tokens(bare) + groups.estimate_tokens(full)) // 2

        def prompt(room):
            self.cli(room, "next", "--tokens", str(limit))
            raw = (self.root / room / "manual" / "prompt.txt").read_text(encoding="utf-8")
            self.assertLessEqual(groups.estimate_tokens(raw), limit)
            return json.loads(raw.split("\nDATA\n", 1)[1])

        def items(data):
            return [m for g in data["groups"] for m in g["messages"]]

        first = prompt("a")
        sent = items(first)
        self.assertLess(len(sent), 1 + len(statements))
        reply = self.root / "reply.json"
        reply.write_text(json.dumps({"batch_id": first["batch_id"], **{s: [] for s in extract.SECTIONS},
                                     "ignored": {"handled": [m["a"] for m in sent]}}), encoding="utf-8")
        self.cli("a", "apply", str(reply))
        commit = self.remote.transaction
        lost = False

        def no_ack(stmts, *args):
            nonlocal lost
            result = commit(stmts, *args)
            if not lost and any('INTO "transcripts"' in sql for sql, _ in stmts):
                lost = True
                raise DatabaseError("Synthetic acknowledgement loss after commit")
            return result

        with patch.object(self.remote, "transaction", no_ack):
            self.cli("a", "push")
        self.assertTrue(lost)
        self.assertIn("Pushed: 0 change(s)", self.cli("a", "push"))
        self.pull("b")
        first_texts = [m["text"] for m in sent]
        self.assertEqual(first_texts, ["Start", *statements][:len(sent)])
        self.assertEqual(items(prompt("b"))[0]["text"], ["Start", *statements][len(sent)])
        self.assertEqual(self.rows("SELECT status FROM transcripts"), [("partially_bundled",)])
        self.assertEqual(self.rows("SELECT name FROM sqlite_master WHERE name='guard_legacy_meeting_export'"), [])

    def test_manual_push_checks_active_run_inside_transaction(self):
        local = self.pull()
        local_sql(local, "INSERT INTO notes(id,type,title,first_seen) VALUES ('I-001','info','Local','now')")
        real = self.remote.transaction
        competitor = FakeHrana(self.root / "remote.db")
        self.addCleanup(competitor.conn.close)
        def before_tx(stmts, *args):
            refresh.claim(competitor, "", False)
            return real(stmts, *args)
        with patch.object(self.remote, "transaction", before_tx), self.assertRaisesRegex(SystemExit, "active"):
            self.cli("a", "push")
        self.assertEqual(self.rows("SELECT id FROM notes"), [])

    def test_manual_push_checks_finished_run_again_between_chunks(self):
        local = self.pull()
        with closing(sqlite3.connect(local)) as db, db:
            note(db, "I-001", "First manual chunk")
            note(db, "I-002", "Second manual chunk")
        real = self.remote.transaction
        calls = 0
        def before_tx(stmts, *args):
            nonlocal calls
            calls += 1
            if calls == 2:
                self.legacy_run(lambda: note(self.remote, "I-002", "Hosted second chunk"))
            return real(stmts, *args)
        with patch.object(snapshot, "CHUNK_STATEMENTS", 1), patch.object(self.remote, "transaction", before_tx), \
                self.assertRaisesRegex(SystemExit, "intervened"):
            self.cli("a", "push")
        self.assertEqual(self.rows("SELECT title FROM notes ORDER BY id"), [("First manual chunk",), ("Hosted second chunk",)])

    def test_two_manual_pulls_and_pre_fence_copy_fail_closed(self):
        a, b = self.pull("a"), self.pull("b")
        for path, title in [(a, "A"), (b, "B")]:
            with closing(sqlite3.connect(path)) as db, db:
                note(db, "I-001", title)
                log(db, title)
        self.cli("a", "push")
        with self.assertRaisesRegex(SystemExit, "intervened"):
            self.cli("b", "push")
        local_sql(b.with_name("base.db"), "DROP TABLE _snapshot_fence")
        with self.assertRaisesRegex(SystemExit, "no compatible write fence"):
            self.cli("b", "push")
        self.assertEqual(self.rows("SELECT title FROM notes"), [("A",)])
        self.assertEqual(self.rows("SELECT patch_yaml FROM patch_logs"), [("A",)])
        self.assertIn("Pushed: 0 change(s)", self.cli("a", "push"))

    def test_unowned_identical_task_row_keeps_its_id_and_separate_detail_parent(self):
        local = self.pull()
        with closing(sqlite3.connect(local)) as db, db:
            add_task(db, "T-001", "Independent task")
            db.execute("INSERT INTO details VALUES ('detail', 'Offline detail', 'T-001')")
        add_task(self.remote, "T-001", "Independent task")  # same bytes, no ownership receipt
        self.remote.execute("UPDATE sync_state SET value='2' WHERE key='next_task_seq'")
        self.remote.execute("INSERT INTO operations VALUES ('web-op','T-001','now')")
        self.cli("a", "push")
        self.assertEqual(self.rows("SELECT id FROM tasks ORDER BY id"), [("T-001",), ("T-002",)])
        self.assertEqual(self.rows("SELECT parent FROM details"), [("T-002",)])
        self.assertEqual(self.rows("SELECT task_id FROM operations"), [("T-001",)])
        self.assertEqual(self.rows("SELECT value FROM sync_state WHERE key='next_task_seq'"), [("3",)])

    def test_job_checkpoint_retry_preserves_edited_committed_tasks_and_markers(self):
        note(self.remote, "I-001", "Base note")
        self.remote.execute("INSERT INTO raw_items(source_key,source_type,item_timestamp,modified_token,payload_json,fetched_at)"
                            " VALUES ('chat:one','chat','now','v1','{}','now')")
        run, gen = refresh.claim(self.remote, "", False)
        job = refresh.Job(self.remote, run, gen, refresh.Log(False, io.StringIO()), self.root)
        snapshot.download(self.remote, job.local)
        snapshot.copy(job.local, job.base)
        ids = [("T-001", None), ("T-002", "jira:SYN-123")]
        with closing(sqlite3.connect(job.local)) as db, db:
            for task_id, source_id in ids:
                add_task(db, task_id, "Extracted", source_id=source_id)
                db.execute("INSERT INTO details VALUES (?, 'Evidence', ?)", (f"ref:{task_id}", task_id))
            db.execute("UPDATE sync_state SET value='3' WHERE key='next_task_seq'")
            db.execute("UPDATE notes SET title='Updated locally'")
            db.execute("UPDATE raw_items SET processed=1")
        real = self.remote.transaction
        edited = False
        def edit_after_first_commit(stmts, *args):
            nonlocal edited
            if not edited and any(s.startswith('UPDATE "notes"') for s, _ in stmts):
                edited = True
                self.assertEqual(self.rows("SELECT id FROM tasks ORDER BY id"), [(i,) for i, _ in ids])
                self.assertEqual(self.rows("SELECT processed FROM raw_items"), [(0,)])
                self.remote.execute("UPDATE tasks SET title='User title', notes='User notes', revision=revision+1")
                for task_id, _ in ids:
                    self.remote.execute("INSERT INTO task_history(task_id,at,actor,action) VALUES (?,'now','user','edit')", [task_id])
                # Force replanning the later chunk, independent of the two task edits.
                self.remote.execute("UPDATE notes SET closed_at='now' WHERE id='I-001'")
            return real(stmts, *args)
        with patch.object(snapshot, "CHUNK_STATEMENTS", 3), patch.object(self.remote, "transaction", edit_after_first_commit):
            job.checkpoint("chunk")
        self.assertTrue(edited)
        self.assertEqual(self.rows("SELECT id,source_id,title,notes,revision FROM tasks ORDER BY id"),
                         [(i, s, "User title", "User notes", 2) for i, s in ids])
        for path in (job.local, job.base):
            self.assertEqual(local_sql(path, "SELECT id,title,revision FROM tasks ORDER BY id"),
                             [(i, "User title", 2) for i, _ in ids])
        self.assertEqual(self.rows("SELECT task_id FROM task_history ORDER BY task_id"), [(i,) for i, _ in ids])
        self.assertEqual(self.rows("SELECT parent FROM details ORDER BY ref"), [(i,) for i, _ in ids])
        self.assertEqual(self.rows("SELECT processed FROM raw_items"), [(1,)])
        self.assertEqual(self.rows("SELECT value FROM sync_state WHERE key='next_task_seq'"), [("3",)])
        self.assertEqual(self.rows("SELECT title,closed_at FROM notes"), [("Updated locally", "now")])
        job.checkpoint("chunk")
        self.assertEqual(self.rows("SELECT revision FROM tasks ORDER BY id"), [(2,), (2,)])
        local_sql(job.local, "UPDATE tasks SET requester='Team'")
        job.checkpoint("review")
        self.assertEqual(self.rows("SELECT title,notes,requester,revision FROM tasks ORDER BY id"),
                         [("User title", "User notes", "Team", 3)] * 2)
        self.remote.execute("UPDATE google_connection SET generation=generation+1 WHERE id=1")
        local_sql(job.local, "UPDATE tasks SET requester='Do not publish'")
        with self.assertRaises(GuardFailed):
            job.checkpoint("review")
        self.assertEqual(self.rows("SELECT requester FROM tasks"), [("Team",)] * 2)

    def interrupted_push(self):
        local = self.pull()
        with closing(sqlite3.connect(local)) as db, db:
            add_task(db, "T-001", "Original")
            note(db, "I-001", "Remaining")
        real = self.remote.transaction
        def crash_after_commit(stmts, *args):
            real(stmts, *args)
            raise KeyboardInterrupt("process stopped before it could persist the acknowledgement")
        with patch.object(snapshot, "CHUNK_STATEMENTS", 1), patch.object(self.remote, "transaction", crash_after_commit), \
                self.assertRaises(KeyboardInterrupt):
            self.cli("a", "push")
        self.assertEqual(self.rows("SELECT id,title FROM tasks"), [("T-001", "Original")])
        self.assertEqual(self.rows("SELECT id FROM notes"), [])
        self.remote.execute("UPDATE tasks SET title='Changed on website', revision=2 WHERE id='T-001'")
        return local

    def test_fresh_cli_invocation_recovers_exact_commit_and_resumes_remaining_rows(self):
        self.interrupted_push()
        self.cli("a", "push")
        self.assertEqual(self.rows("SELECT id,title,revision FROM tasks"), [("T-001", "Changed on website", 2)])
        self.assertEqual(self.rows("SELECT title FROM notes"), [("Remaining",)])
        self.assertIn("Pushed: 0 change(s)", self.cli("a", "push"))

    def test_unknown_commit_then_different_writer_never_guesses_or_discards_journal(self):
        local = self.interrupted_push()
        before = local_sql(local.with_name("base.db"), "SELECT token,pending FROM _snapshot_fence")
        self.assertTrue(json.loads(before[0][1])[0])
        second = self.pull("b")
        with closing(sqlite3.connect(second)) as db, db:
            note(db, "I-002", "Other writer")
        self.cli("b", "push")
        with self.assertRaisesRegex(SystemExit, "intervened.*Keep your manual/"):
            self.cli("a", "push")
        self.assertEqual(local_sql(local.with_name("base.db"), "SELECT token,pending FROM _snapshot_fence"), before)
        self.assertEqual(self.rows("SELECT id,title,revision FROM tasks"), [("T-001", "Changed on website", 2)])
        self.assertEqual(self.rows("SELECT id,title FROM notes"), [("I-002", "Other writer")])

    def test_conflicting_unique_source_identity_is_not_a_replay(self):
        local = self.pull()
        with closing(sqlite3.connect(local)) as db, db:
            add_task(db, "T-001", "Local", source_id="jira:ONE")
        add_task(self.remote, "T-009", "Independent", source_id="jira:ONE")
        with self.assertRaisesRegex(SystemExit, "already exists without this snapshot's commit receipt"):
            self.cli("a", "push")
        self.assertEqual(self.rows("SELECT id,title,source_id FROM tasks"), [("T-009", "Independent", "jira:ONE")])

    def test_user_deleted_committed_task_is_not_recreated_in_either_copy(self):
        local = self.interrupted_push()
        self.remote.execute("DELETE FROM tasks WHERE id='T-001'")
        self.cli("a", "push")
        for path in (local, local.with_name("base.db")):
            self.assertEqual(local_sql(path, "SELECT id FROM tasks"), [])
        self.assertEqual(self.rows("SELECT id FROM tasks"), [])
        self.assertEqual(self.rows("SELECT title FROM notes"), [("Remaining",)])

    def test_lost_ack_preserves_new_private_work_and_new_remote_edit(self):
        add_task(self.remote, "T-001", "Shared")
        local = self.pull()
        local_sql(local, "UPDATE tasks SET requester='Local request'")
        self.remote.execute("UPDATE tasks SET notes='User notes', revision=2")
        real = self.remote.transaction
        def crash(stmts, *args):
            real(stmts, *args)
            raise KeyboardInterrupt()
        with patch.object(self.remote, "transaction", crash), self.assertRaises(KeyboardInterrupt):
            self.cli("a", "push")
        self.remote.execute("UPDATE tasks SET title='New user title', revision=revision+1")
        local_sql(local, "UPDATE tasks SET impact='high'")
        self.cli("a", "push")
        sql = "SELECT title,notes,requester,impact,revision FROM tasks"
        expected = [("New user title", "User notes", "Local request", "high", 5)]
        self.assertEqual(self.rows(sql), expected)
        self.assertEqual(local_sql(local, sql), expected)
        self.assertEqual(local_sql(local.with_name("base.db"), sql), expected)

    def test_restart_after_local_ack_commit_before_base_ack_commit(self):
        add_task(self.remote, "T-001", "Shared")
        local = self.pull()
        local_sql(local, "UPDATE tasks SET requester='Local request'")
        self.remote.execute("UPDATE tasks SET notes='User notes', revision=2")
        original = snapshot._put
        def fail_at_base(db, table, pk, key, row):
            if Path(db.execute("PRAGMA database_list").fetchone()[2]).name == "base.db":
                raise KeyboardInterrupt()
            return original(db, table, pk, key, row)
        with patch.object(snapshot, "_put", fail_at_base), self.assertRaises(KeyboardInterrupt):
            self.cli("a", "push")
        self.assertEqual(local_sql(local, "SELECT revision FROM tasks"), [(3,)])
        self.assertEqual(local_sql(local.with_name("base.db"), "SELECT revision FROM tasks"), [(1,)])
        self.cli("a", "push")
        self.assertEqual(self.rows("SELECT requester,notes,revision FROM tasks"), [("Local request", "User notes", 3)])
        self.assertEqual(local_sql(local.with_name("base.db"), "SELECT revision FROM tasks"), [(3,)])

    def test_late_request_cannot_write_after_an_unapplied_attempt_is_retired(self):
        local = self.pull()
        with closing(sqlite3.connect(local)) as db, db:
            add_task(db, "T-001", "Private draft")
        delayed = []
        def suspend(stmts, cond, args):
            delayed.append((stmts, cond, args))
            raise KeyboardInterrupt()
        with patch.object(self.remote, "transaction", suspend), self.assertRaises(KeyboardInterrupt):
            self.cli("a", "push")
        self.assertEqual(self.rows("SELECT value FROM meta WHERE key='snapshot_write_token'"), [])
        # The operator retracts the unsent draft before retry. A no-op success is
        # sound only after a still-pending copy of that old transaction is fenced out.
        local_sql(local, "DELETE FROM tasks WHERE id='T-001'")
        self.assertIn("Pushed: 0 change(s)", self.cli("a", "push"))
        with self.assertRaises(GuardFailed):
            self.remote.transaction(*delayed[0])
        self.assertEqual(self.rows("SELECT id FROM tasks"), [])

    def test_mismatched_base_and_local_or_destination_refuses_even_on_initial_epoch(self):
        self.remote.endpoint = "https://workspace-a.invalid/v2/pipeline"
        original = self.pull()
        other = self.pull("b")
        snapshot.copy(original, other)
        with self.assertRaisesRegex(SystemExit, "do not match"):
            self.cli("b", "push")
        self.remote.endpoint = "https://workspace-b.invalid/v2/pipeline"
        with self.assertRaisesRegex(SystemExit, "do not match"):
            self.cli("a", "push")
        self.assertEqual(self.rows("SELECT value FROM meta WHERE key='snapshot_write_token'"), [])

    def test_completed_job_with_edited_checkpoint_invalidates_prior_manual_note_and_audit(self):
        manual_copy = self.pull()
        with closing(sqlite3.connect(manual_copy)) as db, db:
            note(db, "I-001", "Earlier manual note")
            log(db, "earlier manual audit")
        run, gen = refresh.claim(self.remote, "", False)
        job = refresh.Job(self.remote, run, gen, refresh.Log(False, io.StringIO()), self.root)
        snapshot.download(self.remote, job.local)
        snapshot.copy(job.local, job.base)
        with closing(sqlite3.connect(job.local)) as db, db:
            add_task(db, "T-001", "From first chunk")
            note(db, "I-001", "Hosted note")
            log(db, "hosted audit")
        real = self.remote.transaction
        def crash(stmts, *args):
            real(stmts, *args)
            raise KeyboardInterrupt()
        with patch.object(snapshot, "CHUNK_STATEMENTS", 1), patch.object(self.remote, "transaction", crash), \
                self.assertRaises(KeyboardInterrupt):
            job.checkpoint("chunk")
        self.remote.execute("UPDATE tasks SET title='New title', revision=2")
        job.checkpoint("ai-stopped")  # Same pending delta under a different stage label.
        local_sql(job.local, "UPDATE tasks SET requester='Next checkpoint'")
        job.checkpoint("chunk")  # A genuinely new edit reuses the original label.
        refresh.finish(self.remote, run, gen, "partial", "", {}, job.counts)
        with self.assertRaisesRegex(SystemExit, "intervened"):
            self.cli("a", "push")
        self.assertEqual(self.rows("SELECT id,title,requester,revision FROM tasks"), [("T-001", "New title", "Next checkpoint", 3)])
        self.assertEqual(self.rows("SELECT id,title FROM notes"), [("I-001", "Hosted note")])
        self.assertEqual(self.rows("SELECT id,patch_yaml FROM patch_logs"), [(1, "hosted audit")])

    def test_noop_push_rechecks_fence_before_reporting_success(self):
        self.pull()
        changed = False
        real = snapshot._rows
        def after_preflight(*args):
            nonlocal changed
            if not changed:
                changed = True
                self.legacy_run()
            return real(*args)
        with patch.object(snapshot, "_rows", after_preflight), self.assertRaisesRegex(SystemExit, "intervened"):
            self.cli("a", "push")
        self.assertEqual(self.rows("SELECT value FROM meta WHERE key='snapshot_write_token'"), [])
