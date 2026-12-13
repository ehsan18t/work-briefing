"""Only the bounded calendar summary participates in roster change detection."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from connectors.calendar import sync_calendar
from core.db import WorkspaceDB


class CalendarMetadataTest(unittest.TestCase):
    def test_people_fingerprint(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        db = WorkspaceDB(root / "fixture.db", root / "backups")
        service = Mock()
        execute = service.events.return_value.list.return_value.execute
        me = {"self": True, "displayName": "Me", "responseStatus": "accepted"}
        guest = {"displayName": "Guest", "responseStatus": "tentative"}
        event = {
            "id": "planning", "summary": "Planning", "recurringEventId": "series",
            "start": {"dateTime": "2026-12-01T08:22:00Z"},
            "end": {"dateTime": "2026-12-01T08:42:00Z"},
            "attendees": [me, guest], "organizer": {"displayName": "Host"},
            "attachments": [{"fileId": "fixture", "title": "Agenda",
                             "mimeType": "application/vnd.google-apps.document"}],
        }
        execute.return_value = {"items": [event]}

        def sync(result):
            execute.reset_mock()
            stats, _ = sync_calendar(service, db, {"user": {"email": "me@example.test"}})
            execute.assert_called_once()
            self.assertEqual(stats[result], 1)
            row, = db.get_raw_items("calendar")
            self.assertEqual(row["thread_id"], "series")
            self.assertEqual(row["item_timestamp"], event["start"]["dateTime"])
            self.assertEqual(row["payload"]["attached_docs"], ["Agenda"])
            self.assertNotIn("change_hint", row["payload"])
            return row["payload"]

        self.assertEqual(sync("inserted")["attached_doc_ids"], ["fixture"])
        event["attachments"][0]["fileId"] = "other"
        self.assertEqual(sync("updated")["attached_doc_ids"], ["other"])
        event["organizer"] = {"email": "new@example.test"}
        self.assertEqual(sync("updated")["organizer"], "new@example.test")
        guest["responseStatus"] = "declined"
        original = sync("updated")
        self.assertEqual(original["attendees"], ["Me (accepted)", "Guest (declined)"])
        del event["organizer"]
        event.update(attendeesOmitted=True, attendees=[guest])
        self.assertEqual(sync("unchanged"), original)
        event.update(attendeesOmitted=False, attendees=[me])
        self.assertEqual(sync("updated")["attendees"], ["Me (accepted)"])
        event["attendees"] = []
        self.assertNotIn("attendees", sync("updated"))
        del event["attendees"]
        sync("unchanged")
        event["attendees"] = [{"displayName": str(i)} for i in range(14)]
        self.assertEqual(sync("updated")["attendees"][-1], "... +4 more")
        event["attendees"][-1]["displayName"] = "Outside summary"
        sync("unchanged")
