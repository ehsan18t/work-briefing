"""Offline task source identity checks for the admin import."""
import shutil
import sqlite3
import unittest
from contextlib import closing
from unittest import mock

import test_hosted
from jobs import snapshot


class TaskSourceImport(unittest.TestCase):
    def setUp(self):
        self.fixture = test_hosted.AdminImport()
        self.fixture.setUp()
        self.ws = self.fixture.ws
        self.addCleanup(shutil.rmtree, self.fixture.tmp)
        self.addCleanup(self.ws.conn.close)
        self.addCleanup(self.fixture.ctl.conn.close)

    def set_local_source(self, source_id):
        with closing(sqlite3.connect(self.fixture.source)) as db, db:
            db.execute("UPDATE tasks SET source_id = ? WHERE id = 'T-001'", (source_id,))

    def test_shared_source_reports_only_task_ids_before_writing(self):
        config = self.fixture.tmp / "import.yaml"
        config.write_text("money:\n  currency: BDT\n", encoding="utf-8")
        for source_id in ("private-source", ""):
            with self.subTest(source_id=source_id):
                self.set_local_source(source_id)
                self.ws.execute("DELETE FROM tasks")
                test_hosted.add_task(self.ws, "T-002", "Hosted task", source_id=source_id)
                before = self.ws.conn.total_changes
                with mock.patch.object(snapshot, "write_back") as write_back, self.assertRaises(SystemExit) as error:
                    self.fixture.run_import(str(config))
                self.assertEqual(
                    str(error.exception),
                    "Import stopped: conflicting IDs already exist in the workspace:\n"
                    "  tasks sharing source_id: remote=T-002, local=T-001",
                )
                write_back.assert_not_called()
                self.assertEqual(self.ws.conn.total_changes, before)

    def test_exact_comparison_and_same_task_replay(self):
        self.set_local_source("Source")
        test_hosted.add_task(self.ws, "T-002", "Hosted task", source_id="source")
        self.fixture.run_import()
        self.fixture.run_import()
        self.assertEqual(
            self.ws.execute("SELECT id, source_id FROM tasks ORDER BY id"),
            [{"id": "T-001", "source_id": "Source"}, {"id": "T-002", "source_id": "source"}],
        )

    def test_null_sources_are_independent(self):
        test_hosted.add_task(self.ws, "T-002", "Hosted task")
        self.fixture.run_import()
        self.assertEqual(self.ws.execute("SELECT id FROM tasks ORDER BY id"), [{"id": "T-001"}, {"id": "T-002"}])
