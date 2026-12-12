"""Calendar provenance belongs to the connection, not to an editable snapshot."""
import io
import sqlite3
import tempfile
import unittest
from argparse import Namespace
from contextlib import chdir, closing, redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from jobs import admin, manual, snapshot
from test_hosted import add_task, workspace


class CalendarSnapshot(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.ws = workspace(root)
        self.addCleanup(self.ws.conn.close)
        self.ws.execute("INSERT INTO settings(id,version,data_json,updated_at) VALUES(1,1,'{}','now')")
        self.enterContext(chdir(root))
        self.enterContext(redirect_stdout(io.StringIO()))
        self.platform = Mock()
        self.platform.group_db.return_value = self.ws
        self.enterContext(patch.object(manual, "Platform", return_value=self.platform))
        control = Mock()
        control.execute.return_value = [{"db_url": "https://workspace.invalid"}]
        for module in (manual, admin):
            self.enterContext(patch.object(module, "control", return_value=control))
        self.args = Namespace(email="fixture@example.test", force=False, db=manual.LOCAL, config="", usage="unused")

    def pull(self):
        manual.cmd_pull(self.args)
        with closing(sqlite3.connect(manual.LOCAL)) as db, db:
            add_task(db, "T-001", "Local invite", kind="rsvp", source_id="rsvp:repeat")

    def switch(self, account):
        # The Worker fixture independently exercises this atomic change in saveConnection.
        self.ws.transaction([
            ("INSERT OR REPLACE INTO sync_state VALUES ('calendar_epoch',?)", [account * 32]),
            ("INSERT OR REPLACE INTO meta VALUES ('snapshot_write_token',?)", ["receipt-" + account]),
        ])

    def test_old_pull_cannot_publish_or_import_its_invite_after_a_switch(self):
        self.pull()
        self.switch("b")
        with self.assertRaisesRegex(SystemExit, "intervened"):
            manual.cmd_push(self.args)
        with self.assertRaisesRegex(SystemExit, "calendar account"):
            admin.cmd_import(self.platform, self.args)
        self.assertEqual(self.ws.execute(snapshot.CALENDAR_EPOCH), [{"value": "b" * 32}])
        self.assertEqual(self.ws.execute("SELECT id FROM tasks"), [])

    def test_switch_during_manual_write_invalidates_receipt_even_after_preflight(self):
        self.switch("a")
        self.pull()
        transaction = self.ws.transaction

        def switch_and_write(*args):
            with patch.object(self.ws, "transaction", transaction):
                self.switch("b")
            return transaction(*args)

        with patch.object(self.ws, "transaction", switch_and_write), self.assertRaisesRegex(SystemExit, "intervened"):
            manual.cmd_push(self.args)
        with self.assertRaisesRegex(SystemExit, "calendar account"):
            admin.cmd_import(self.platform, self.args)
        self.assertEqual(self.ws.execute(snapshot.CALENDAR_EPOCH), [{"value": "b" * 32}])
        self.assertEqual(self.ws.execute("SELECT id FROM tasks"), [])

    def test_snapshot_edits_cannot_insert_replace_or_drop_marker_before_writing_tasks(self):
        self.pull()
        with closing(sqlite3.connect(manual.LOCAL)) as db, db:
            db.execute("INSERT INTO sync_state VALUES('calendar_epoch','foreign')")
        with self.assertRaisesRegex(SystemExit, "calendar account"):
            manual.cmd_push(self.args)
        with self.assertRaisesRegex(SystemExit, "calendar account"):
            admin.cmd_import(self.platform, self.args)
        self.assertEqual(self.ws.execute(snapshot.CALENDAR_EPOCH), [])
        self.assertEqual(self.ws.execute("SELECT id FROM tasks"), [])

        self.switch("b")
        self.args.force = True
        self.pull()
        for sql in ("UPDATE sync_state SET value='foreign'", "DELETE FROM sync_state"):
            with closing(sqlite3.connect(manual.LOCAL)) as db, db:
                db.execute(sql + " WHERE key='calendar_epoch'")
            with self.assertRaisesRegex(SystemExit, "calendar account"):
                manual.cmd_push(self.args)
            with self.assertRaisesRegex(SystemExit, "calendar account"):
                admin.cmd_import(self.platform, self.args)
            self.assertEqual(self.ws.execute("SELECT id FROM tasks"), [])
            self.assertEqual(self.ws.execute(snapshot.CALENDAR_EPOCH), [{"value": "b" * 32}])

    def test_manual_copies_must_also_match_the_workspace(self):
        self.switch("b")
        self.pull()
        for path in (manual.LOCAL, manual.BASE):
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("DELETE FROM sync_state WHERE key='calendar_epoch'")
        with self.assertRaisesRegex(SystemExit, "intervened"):
            manual.cmd_push(self.args)
        self.assertEqual(self.ws.execute("SELECT id FROM tasks"), [])
        self.assertEqual(self.ws.execute(snapshot.CALENDAR_EPOCH), [{"value": "b" * 32}])

    def test_same_epoch_push_and_import_still_work(self):
        self.switch("b")
        self.pull()
        self.ws.execute("UPDATE google_connection SET generation = generation + 1")
        manual.cmd_push(self.args)
        self.assertEqual(self.ws.execute("SELECT id FROM tasks"), [{"id": "T-001"}])
        with closing(sqlite3.connect(manual.LOCAL)) as db, db:
            add_task(db, "T-002", "Also local")
        admin.cmd_import(self.platform, self.args)
        self.assertEqual(self.ws.execute("SELECT id FROM tasks ORDER BY id"), [{"id": "T-001"}, {"id": "T-002"}])
        self.assertEqual(self.ws.execute(snapshot.CALENDAR_EPOCH), [{"value": "b" * 32}])
