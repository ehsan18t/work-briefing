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
        org_payload = sync("updated")
        self.assertEqual(org_payload["organizer"], "new@example.test")
        self.assertEqual(org_payload["organizer_email"], "new@example.test")
        guest["responseStatus"] = "declined"
        original = sync("updated")
        self.assertEqual(original["attendees"], ["Me (accepted)", "Guest (declined)"])
        self.assertEqual(original["attendee_count"], 2)
        self.assertEqual(
            original["attendee_records"],
            [
                {"name": "Me", "email": "", "status": "accepted", "self": True},
                {"name": "Guest", "email": "", "status": "declined"},
            ],
        )
        del event["organizer"]
        event.update(attendeesOmitted=True, attendees=[guest])
        self.assertEqual(sync("unchanged"), original)
        event.update(attendeesOmitted=False, attendees=[me])
        one = sync("updated")
        self.assertEqual(one["attendees"], ["Me (accepted)"])
        self.assertEqual(one["attendee_count"], 1)
        self.assertNotIn("organizer_email", one)
        event["attendees"] = []
        empty = sync("updated")
        self.assertNotIn("attendees", empty)
        self.assertNotIn("attendee_records", empty)
        self.assertNotIn("attendee_count", empty)
        del event["attendees"]
        sync("unchanged")
        event["attendees"] = [{"displayName": str(i)} for i in range(34)]
        big = sync("updated")
        self.assertEqual(big["attendees"][-1], "... +24 more")
        self.assertEqual(big["attendee_count"], 34)
        self.assertEqual(len(big["attendee_records"]), 30)
        event["attendees"][-1]["displayName"] = "Outside summary"
        sync("unchanged")
