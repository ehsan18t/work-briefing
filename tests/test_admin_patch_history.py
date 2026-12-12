"""Offline import must preserve both local and hosted patch audit history."""
import shutil
import sqlite3
import unittest
from contextlib import closing
from unittest import mock

import test_hosted
from jobs import snapshot

COLUMNS = "id, batch_id, applied_at, backup_path, patch_yaml, summary_json"
INSERT = f"INSERT INTO patch_logs ({COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)"
PATCH = (7, None, "2026-12-01", "backup.db", "items: []", '{"count":0}')


class PatchHistoryImport(unittest.TestCase):
    def setUp(self):
        self.fixture = test_hosted.AdminImport()
        self.fixture.setUp()
        self.ws = self.fixture.ws
        self.addCleanup(shutil.rmtree, self.fixture.tmp)
        self.addCleanup(self.ws.conn.close)
        self.addCleanup(self.fixture.ctl.conn.close)
        with closing(sqlite3.connect(self.fixture.source)) as db, db:
            db.execute(INSERT, PATCH)

    def test_each_conflicting_field_stops_before_write_back_and_reports_only_id(self):
        config = self.fixture.tmp / "import.yaml"
        config.write_text("money:\n  currency: BDT\n", encoding="utf-8")
        for index, field in enumerate(("batch_id", "applied_at", "backup_path", "patch_yaml", "summary_json"), 1):
            with self.subTest(field=field):
                row = list(PATCH)
                row[index] = "different"
                self.ws.execute("DELETE FROM patch_logs")
                self.ws.execute(INSERT, row)
                before = self.ws.conn.total_changes
                with mock.patch.object(snapshot, "write_back") as write_back, self.assertRaises(SystemExit) as error:
                    self.fixture.run_import(str(config))
                self.assertEqual(
                    str(error.exception),
                    "Import stopped: conflicting IDs already exist in the workspace:\n  patch_logs 7",
                )
                write_back.assert_not_called()
                self.assertEqual(self.ws.conn.total_changes, before)

    def test_disjoint_history_and_identical_replay(self):
        other = (8, "other-batch", "2026-12-02", "other.db", "items: []", "{}")
        self.ws.execute(INSERT, other)
        self.fixture.run_import()
        self.fixture.run_import()
        rows = self.ws.conn.execute(f"SELECT {COLUMNS} FROM patch_logs ORDER BY id")
        self.assertEqual([tuple(row) for row in rows], [PATCH, other])
        self.assertEqual(self.ws.execute("SELECT id FROM tasks"), [{"id": "T-001"}])
