"""Hosted calendar reads use the current epoch; retained evidence stays intact."""
import hashlib
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import Mock

from connectors.calendar import sync_calendar
from core import extract, localtime, page, structured
from core.db import WorkspaceDB


class CalendarEpochTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.db = WorkspaceDB(root / "fixture.db", root / "backups")
        self.now = datetime.now(timezone.utc).replace(microsecond=0)
        self.start = localtime.utc_stamp((self.now + timedelta(hours=1)).isoformat())

    def sync(self, title, status="needsAction", calendar="primary"):
        service = Mock()
        event = {
            "id": "shared", "summary": title, "recurringEventId": "repeat",
            "start": {"dateTime": self.start},
            "end": {"dateTime": (self.now + timedelta(hours=2)).isoformat()},
            "attendees": [{"self": True, "responseStatus": status}],
        }
        service.events.return_value.list.return_value.execute.return_value = {"items": [event]}
        stats, _ = sync_calendar(service, self.db, {"calendar": {"calendar_ids": [calendar]}})
        return stats

    def reconcile(self):
        structured.sync_structured(self.db, {}, {"calendar"}, self.now)

    def test_same_series_and_event_on_replacement_cannot_update_or_close_old_rsvp(self):
        self.sync("First account")
        self.reconcile()
        original, = self.db.get_tasks()
        self.assertEqual(original["source_id"], "rsvp:repeat")
        old, = self.db.get_raw_items("calendar")
        self.assertEqual(old["source_key"], "calendar:primary:shared")

        epoch = "c" * 32
        self.db.set_sync_value("calendar_epoch", epoch)
        self.assertEqual(self.db.get_raw_items("calendar"), [])
        self.reconcile()
        self.assertEqual(self.db.get_tasks(), [original])
        self.assertEqual(self.sync("Replacement", "accepted")["inserted"], 1)
        self.reconcile()
        self.assertEqual(self.db.get_tasks(), [original])
        prefix = f"calendar@{epoch}:{hashlib.sha256(b'primary').hexdigest()}:"
        current, = self.db.get_raw_items("calendar")
        self.assertEqual(current["source_key"], prefix + "shared")
        self.assertEqual(current["thread_id"], prefix + "series:repeat")
        self.assertNotIn("change_hint", current["payload"])
        self.assertEqual(self.sync("Replacement")["updated"], 1)
        self.reconcile()
        tasks = {t["source_id"]: t for t in self.db.get_tasks()}
        self.assertEqual(tasks["rsvp:repeat"], original)
        self.assertEqual(tasks["rsvp:" + prefix + "series:repeat"]["status"], "open")
        for lines in (extract.calendar_lines(self.db), page._schedule(self.db, localtime.today())):
            self.assertIn("Replacement", str(lines))
            self.assertNotIn("First account", str(lines))

        self.sync("Replacement", "accepted")
        self.reconcile()
        tasks = {t["source_id"]: t for t in self.db.get_tasks()}
        self.assertEqual(tasks["rsvp:repeat"], original)
        self.assertEqual(tasks["rsvp:" + prefix + "series:repeat"]["status"], "completed")
        self.assertEqual(self.db.get_raw_item_payload(old["source_key"]), old["payload"])

    def test_worker_row_is_the_python_baseline_only_for_its_epoch(self):
        calendar = "team@example.test"
        epoch = "b" * 32
        self.db.set_sync_value("calendar_epoch", epoch)
        prefix = f"calendar@{epoch}:{hashlib.sha256(calendar.encode()).hexdigest()}:"
        self.db.upsert_raw_item(
            source_type="calendar", source_key=prefix + "shared", thread_id=prefix + "series:repeat",
            container=calendar, item_timestamp=self.start, modified_token="live-fixture",
            payload={"title": "Worker", "start": self.start}, mark_unprocessed=False,
        )
        self.assertEqual(self.sync("Python", calendar=calendar)["updated"], 1)
        row, = self.db.get_raw_items("calendar")
        self.assertIn("RENAMED from 'Worker'", row["payload"]["change_hint"])
        self.assertNotIn(calendar, row["source_key"])
        self.assertEqual(row["thread_id"], prefix + "series:repeat")
        self.db.set_sync_value("calendar_epoch", "a" * 32)
        self.assertEqual(self.sync("Another", calendar=calendar)["inserted"], 1)
        new, = self.db.get_raw_items("calendar")
        self.assertNotIn("change_hint", new["payload"])
        self.assertNotEqual(new["thread_id"], row["thread_id"])
        self.assertEqual(self.db.get_raw_item_payload(row["source_key"]), row["payload"])
