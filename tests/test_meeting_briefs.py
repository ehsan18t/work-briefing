"""Phase 2 tests: Hard-edge pre-meeting briefs, reschedule-proof caching, AI curation & refresh isolation."""
from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app
from core import localtime, meeting_briefs
from core.db import WorkspaceDB
from core.llm import LLMResult
from core.models import DailyCounter, DailyLimitReached, ModelSpec
from jobs import refresh
from test_hosted import FakeHrana, workspace

NOW = datetime(2026, 12, 14, 9, 0, 0, tzinfo=timezone.utc)


def _base_config() -> dict:
    return {
        "user": {
            "name": "Ehsanul Haque",
            "email": "ehsan@acme.test",
            "aliases": ["Ehsan", "ehsan.alt@acme.test"],
            "timezone": "Asia/Dhaka",
        },
        "projects": [
            {"name": "Project Mohona", "shorthand": "MOH", "jira_site": "https://acme.atlassian.net", "jira_project_keys": ["MOH"]},
            {"name": "Beacon", "shorthand": "BCN", "jira_site": "https://beacon.atlassian.net", "jira_project_keys": ["BCN"]},
        ],
        "chat": {"user_name_overrides": {}},
        "jira": {"enabled": True, "targets": []},
        "ranking": {},
        "storage": {},
    }


def _add_cal(
    db: WorkspaceDB,
    source_key: str,
    *,
    title: str,
    ts: str,
    thread_id: str | None = None,
    container: str = "primary",
    status: str = "confirmed",
    my_rsvp: str = "accepted",
    description: str = "",
    location: str = "",
    meet_link: str = "",
    link: str = "",
    organizer: str = "",
    organizer_email: str = "",
    attendee_records: list[dict] | None = None,
    attendee_count: int | None = None,
    attendees_omitted: bool = False,
    attendees: list[str] | None = None,
    attached_doc_ids: list[str] | None = None,
    attached_docs: list[str] | None = None,
    event_type: str = "default",
    change_hint: str = "",
) -> None:
    payload: dict = {
        "title": title,
        "start": ts,
        "end": ts,
        "status": status,
        "my_rsvp": my_rsvp,
        "event_type": event_type,
        "has_call": bool(meet_link),
    }
    if description:
        payload["description"] = description
    if location:
        payload["location"] = location
    if meet_link:
        payload["meet_link"] = meet_link
    if link:
        payload["link"] = link
    if organizer:
        payload["organizer"] = organizer
    if organizer_email:
        payload["organizer_email"] = organizer_email
    if attendee_records is not None:
        payload["attendee_records"] = attendee_records
    if attendee_count is not None:
        payload["attendee_count"] = attendee_count
    if attendees_omitted:
        payload["attendeesOmitted"] = True
    if attendees is not None:
        payload["attendees"] = attendees
    if attached_doc_ids is not None:
        payload["attached_doc_ids"] = attached_doc_ids
    if attached_docs is not None:
        payload["attached_docs"] = attached_docs
    if change_hint:
        payload["change_hint"] = change_hint
    db.upsert_raw_item(
        source_key=source_key,
        source_type="calendar",
        thread_id=thread_id,
        container=container,
        item_timestamp=ts,
        modified_token=f"tok-{json.dumps(payload, sort_keys=True)}",
        payload=payload,
        mark_unprocessed=False,
    )


def _add_task(
    db: WorkspaceDB,
    tid: str,
    title: str,
    *,
    project: str = "General",
    status: str = "open",
    scope: str = "work",
    kind: str = "task",
    source_id: str | None = None,
    priority: str = "medium",
    due_date: str | None = None,
    requester: str = "",
    waiting_on_me: str = "",
    refs: list[str] | None = None,
    sources: list[str] | None = None,
    evidence: list[dict] | None = None,
    outcome: str = "",
    completed_at: str | None = None,
    link: str = "",
    notes: str = "",
) -> None:
    now_iso = "2026-12-10T09:00:00+00:00"
    with db.connect() as conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO tasks (
                id, title, project, origin, category, status, priority, due_date,
                requester, waiting_on_me, notes, outcome, sources_json, evidence_json,
                kind, source_id, link, refs_json, scope, first_seen, last_activity,
                created_at, updated_at, completed_at
            ) VALUES (?, ?, ?, 'meeting', 'action', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                tid, title, project, status, priority, due_date,
                requester, waiting_on_me, notes, outcome,
                json.dumps(sources or []), json.dumps(evidence or []),
                kind, source_id, link, json.dumps(refs or []), scope,
                now_iso, now_iso, now_iso, now_iso, completed_at,
            ),
        )


def _add_note(
    db: WorkspaceDB,
    nid: str,
    ntype: str,
    title: str,
    *,
    who: str = "",
    due: str | None = None,
    sources: list[str] | None = None,
    evidence: list[dict] | None = None,
    closed_at: str | None = None,
    first_seen: str = "2026-12-11T09:00:00Z",
) -> None:
    with db.connect() as conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO notes (
                id, type, title, who, due, link, sources_json, evidence_json, first_seen, closed_at
            ) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?)
            """,
            (nid, ntype, title, who, due, json.dumps(sources or []), json.dumps(evidence or []), first_seen, closed_at),
        )


def _add_transcript(
    db: WorkspaceDB,
    file_id: str,
    title: str,
    *,
    modified_time: str = "2026-12-11T12:00:00Z",
    extracted_yaml: str = "",
    status: str = "bundled",
    calendar_series_id: str = "",
) -> None:
    with db.connect() as conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO transcripts (
                file_id, title, modified_time, raw_markdown, extracted_yaml, status, calendar_series_id, updated_at
            ) VALUES (?, ?, ?, 'raw', ?, ?, ?, ?)
            """,
            (file_id, title, modified_time, extracted_yaml, status, calendar_series_id, modified_time),
        )


def _get_briefs(db: WorkspaceDB) -> dict[str, dict]:
    with db.connect() as conn:
        rows = conn.execute("SELECT * FROM meeting_briefs").fetchall()
    return {
        r["brief_key"]: {**dict(r), "brief": json.loads(r["brief_json"])}
        for r in rows
    }


class _FakeAIClient:
    def __init__(self, handler, *, chunk_input: int = 60_000, chunk_output: int = 16_000, quota: bool = True):
        self.handler = handler
        self.spec = ModelSpec("fake", "openai_compat", "", "https://fake.invalid", "m1", {}, 30, 100_000, 100, chunk_input, chunk_output)
        self.calls: list[dict] = []
        self._quota = quota
        self.clients = [self]
        self.preset_name = "FakePreset"

    def has_quota(self) -> bool:
        return self._quota

    def count_tokens(self, text: str) -> int:
        return len(text) // 3 + 1

    def generate(self, messages, *, step: str, schema=None, max_retries: int = 3):
        prompt = messages[0][1]
        data = json.loads(prompt.split("\nDATA\n", 1)[1])
        self.calls.append({"prompt": prompt, "data": data, "step": step, "schema": schema})
        out = self.handler(data, len(self.calls))
        if isinstance(out, Exception):
            raise out
        return LLMResult(out if isinstance(out, str) else json.dumps(out))


class MeetingBriefsCachingAndKeysTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = WorkspaceDB(self.root / "w.db", self.root / "backups")
        self.cfg = _base_config()
        localtime.set_timezone("Asia/Dhaka")

    def test_reschedule_and_rsvp_transition_keep_input_hash_with_zero_recompute_and_zero_ai(self):
        _add_cal(
            self.db,
            "calendar:primary:ev-1",
            title="Mohona Weekly Standup",
            ts="2026-12-14T15:00:00Z",
            thread_id="mohseries",
            organizer="Ishmamur Rahman",
            organizer_email="ishmamur@acme.test",
            attendee_records=[
                {"name": "Ehsanul Haque", "email": "ehsan@acme.test", "status": "needsAction", "self": True},
                {"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "needsAction"},
                {"name": "Adib Hasan", "email": "adib@acme.test", "status": "tentative"},
            ],
            attendee_count=3,
            location="Room A",
            meet_link="https://meet.google.com/aaa",
            my_rsvp="needsAction",
        )
        _add_task(self.db, "T-001", "Verify WIF on UAT", project="MOH", requester="Ishmamur Rahman")
        _add_task(self.db, "T-002", "Prepare Mohona rollout checklist", project="MOH", waiting_on_me="Adib Hasan")

        ai = _FakeAIClient(
            lambda data, _n: {
                "briefs": [{
                    "brief_key": data["meetings"][0]["brief_key"],
                    "prep_bullets": [
                        {"text": "Confirm WIF UAT verification status with Ishmamur", "refs": ["T-001"]},
                        {"text": "Share Mohona rollout checklist with Adib", "refs": ["T-002"]},
                    ],
                    "open_tasks": [
                        {"id": "T-001", "reason": "Ishmamur asked for UAT sign-off"},
                        {"id": "T-002", "reason": "Adib waiting on checklist"},
                    ],
                    "waiting_on_others": [],
                }]
            }
        )

        s1 = meeting_briefs.build_meeting_briefs(self.db, self.cfg, ai_client=ai, now=NOW)
        self.assertEqual((s1["written"], s1["ai_curated"]), (1, 1))
        self.assertEqual(len(ai.calls), 1)
        first = _get_briefs(self.db)["primary|mohseries"]
        self.assertEqual(first["mode"], "ai")
        self.assertEqual(len(first["brief"]["prep_bullets"]), 2)

        # Pure reschedule + location/meet_link/link/my_rsvp/change_hint + non-declined attendee RSVP transitions
        _add_cal(
            self.db,
            "calendar:primary:ev-1",
            title="Mohona Weekly Standup",
            ts="2026-12-15T11:30:00Z",
            thread_id="mohseries",
            organizer="Ishmamur Rahman",
            organizer_email="ishmamur@acme.test",
            attendee_records=[
                {"name": "Ehsanul Haque", "email": "ehsan@acme.test", "status": "accepted", "self": True},
                {"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "accepted"},
                {"name": "Adib Hasan", "email": "adib@acme.test", "status": "accepted"},
            ],
            attendee_count=3,
            location="Room B",
            meet_link="https://meet.google.com/bbb",
            link="https://calendar.google.com/event?eid=xyz",
            my_rsvp="accepted",
            change_hint="RESCHEDULED",
        )

        s2 = meeting_briefs.build_meeting_briefs(self.db, self.cfg, ai_client=ai, now=NOW)
        self.assertEqual((s2["written"], s2["unchanged"], s2["ai_curated"]), (0, 1, 0))
        self.assertEqual(len(ai.calls), 1)  # Zero AI calls!
        second = _get_briefs(self.db)["primary|mohseries"]
        self.assertEqual(second["input_hash"], first["input_hash"])
        self.assertEqual(second["mode"], "ai")
        self.assertEqual(second["generated_at"], first["generated_at"])

        # Split recurrence minting a new event_key with identical content updates event_key only, preserving brief_json & mode
        with self.db.connect() as conn:
            conn.execute("DELETE FROM raw_items WHERE source_key = 'calendar:primary:ev-1'")
        _add_cal(
            self.db,
            "calendar:primary:ev-1-split",
            title="Mohona Weekly Standup",
            ts="2026-12-15T12:00:00Z",
            thread_id="mohseries_R20261215T120000Z",
            organizer="Ishmamur Rahman",
            organizer_email="ishmamur@acme.test",
            attendee_records=[
                {"name": "Ehsanul Haque", "email": "ehsan@acme.test", "status": "accepted", "self": True},
                {"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "accepted"},
                {"name": "Adib Hasan", "email": "adib@acme.test", "status": "accepted"},
            ],
            attendee_count=3,
        )
        s3 = meeting_briefs.build_meeting_briefs(self.db, self.cfg, ai_client=ai, now=NOW)
        self.assertEqual((s3["written"], s3["unchanged"], s3["ai_curated"]), (0, 1, 0))
        self.assertEqual(len(ai.calls), 1)
        third = _get_briefs(self.db)["primary|mohseries"]
        self.assertEqual(third["event_key"], "calendar:primary:ev-1-split")
        self.assertEqual(third["mode"], "ai")
        self.assertEqual(third["brief_json"], first["brief_json"])

    def test_description_attendee_series_docs_and_transcript_changes_invalidate_input_hash(self):
        _add_cal(
            self.db,
            "calendar:primary:ev-past",
            title="Mohona Weekly Standup",
            ts="2026-12-11T09:00:00Z",
            thread_id="mohseries",
            attached_doc_ids=["doc-shared-1"],
            attached_docs=["Mohona Running Notes"],
        )
        _add_cal(
            self.db,
            "calendar:primary:ev-next",
            title="Mohona Weekly Standup",
            ts="2026-12-15T09:00:00Z",
            thread_id="mohseries",
            description="Initial agenda",
            attendee_records=[
                {"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "accepted"},
            ],
            attendee_count=2,
            attached_doc_ids=["doc-shared-1"],
            attached_docs=["Mohona Running Notes"],
        )
        _add_transcript(
            self.db,
            "tr-11",
            "Mohona Weekly Standup - 2026/12/11",
            extracted_yaml=json.dumps({"meeting_date": "2026-12-11", "summary": "v1 summary"}),
            calendar_series_id="primary|mohseries",
        )

        meeting_briefs.build_meeting_briefs(self.db, self.cfg, now=NOW)
        h0 = _get_briefs(self.db)["primary|mohseries"]["input_hash"]

        # 1. Description edit invalidates hash
        _add_cal(
            self.db,
            "calendar:primary:ev-next",
            title="Mohona Weekly Standup",
            ts="2026-12-15T09:00:00Z",
            thread_id="mohseries",
            description="Updated agenda covering MOH-42",
            attendee_records=[
                {"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "accepted"},
            ],
            attendee_count=2,
            attached_doc_ids=["doc-shared-1"],
            attached_docs=["Mohona Running Notes"],
        )
        s = meeting_briefs.build_meeting_briefs(self.db, self.cfg, now=NOW)
        self.assertEqual(s["written"], 1)
        h1 = _get_briefs(self.db)["primary|mohseries"]["input_hash"]
        self.assertNotEqual(h1, h0)

        # 2. Attendee declining removes them from active set -> invalidates hash
        _add_cal(
            self.db,
            "calendar:primary:ev-next",
            title="Mohona Weekly Standup",
            ts="2026-12-15T09:00:00Z",
            thread_id="mohseries",
            description="Updated agenda covering MOH-42",
            attendee_records=[
                {"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "declined"},
            ],
            attendee_count=2,
            attached_doc_ids=["doc-shared-1"],
            attached_docs=["Mohona Running Notes"],
        )
        s = meeting_briefs.build_meeting_briefs(self.db, self.cfg, now=NOW)
        self.assertEqual(s["written"], 1)
        h2 = _get_briefs(self.db)["primary|mohseries"]["input_hash"]
        self.assertNotEqual(h2, h1)

        # 3. Series doc added -> invalidates hash
        _add_cal(
            self.db,
            "calendar:primary:ev-past",
            title="Mohona Weekly Standup",
            ts="2026-12-11T09:00:00Z",
            thread_id="mohseries",
            attached_doc_ids=["doc-shared-1", "doc-shared-2"],
            attached_docs=["Mohona Running Notes", "Release Tracker"],
        )
        _add_cal(
            self.db,
            "calendar:primary:ev-next",
            title="Mohona Weekly Standup",
            ts="2026-12-15T09:00:00Z",
            thread_id="mohseries",
            description="Updated agenda covering MOH-42",
            attendee_records=[
                {"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "declined"},
            ],
            attendee_count=2,
            attached_doc_ids=["doc-shared-1", "doc-shared-2"],
            attached_docs=["Mohona Running Notes", "Release Tracker"],
        )
        s = meeting_briefs.build_meeting_briefs(self.db, self.cfg, now=NOW)
        self.assertEqual(s["written"], 1)
        h3 = _get_briefs(self.db)["primary|mohseries"]["input_hash"]
        self.assertNotEqual(h3, h2)
        self.assertEqual([d["file_id"] for d in _get_briefs(self.db)["primary|mohseries"]["brief"]["series_docs"]], ["doc-shared-1", "doc-shared-2"])

        # 4. Linked transcript extracted_yaml changes -> invalidates hash
        _add_transcript(
            self.db,
            "tr-11",
            "Mohona Weekly Standup - 2026/12/11",
            modified_time="2026-12-11T13:00:00Z",
            extracted_yaml=json.dumps({"meeting_date": "2026-12-11", "summary": "v2 updated summary"}),
            calendar_series_id="primary|mohseries",
        )
        s = meeting_briefs.build_meeting_briefs(self.db, self.cfg, now=NOW)
        self.assertEqual(s["written"], 1)
        h4 = _get_briefs(self.db)["primary|mohseries"]["input_hash"]
        self.assertNotEqual(h4, h3)

    def test_custom_agenda_sibling_isolation_revert_cleanup_and_stale_pruning(self):
        # Two normal occurrences + one custom-agenda occurrence in the same series
        for key, ts, desc in [
            ("calendar:primary:ev-1", "2026-12-15T09:00:00Z", "Standard standup"),
            ("calendar:primary:ev-2", "2026-12-16T09:00:00Z", "Deep dive on MOH-99 rollout"),
            ("calendar:primary:ev-3", "2026-12-17T09:00:00Z", "Standard standup"),
        ]:
            _add_cal(
                self.db,
                key,
                title="Mohona Standup",
                ts=ts,
                thread_id="mohseries",
                description=desc,
                attendee_records=[{"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "accepted"}],
                attendee_count=2,
            )
        _add_task(self.db, "T-099", "Ship MOH-99 rollout", project="MOH", refs=["MOH-99"])

        # Also seed a stale brief row (>7 days past, no upcoming occurrence)
        with self.db.connect() as conn:
            conn.execute(
                "INSERT INTO meeting_briefs(brief_key, series_key, event_key, input_hash, mode, brief_json, generated_at, updated_at) "
                "VALUES ('calendar:primary:old-oneoff', '', 'calendar:primary:old-oneoff', 'h', 'deterministic', '{}', "
                "'2026-12-01T00:00:00+00:00', '2026-12-01T00:00:00+00:00')"
            )

        s1 = meeting_briefs.build_meeting_briefs(self.db, self.cfg, now=NOW)
        briefs = _get_briefs(self.db)
        self.assertEqual(set(briefs.keys()), {"primary|mohseries", "calendar:primary:ev-2"})
        self.assertEqual(s1["deleted"], 1)  # stale row pruned
        self.assertEqual(briefs["primary|mohseries"]["event_key"], "calendar:primary:ev-1")
        self.assertEqual(briefs["calendar:primary:ev-2"]["series_key"], "primary|mohseries")
        self.assertEqual([t["id"] for t in briefs["calendar:primary:ev-2"]["brief"]["open_tasks"]], ["T-099"])
        self.assertEqual(briefs["primary|mohseries"]["brief"]["open_tasks"], [])

        # Now ev-2 reverts to series norm -> its custom row MUST be deleted so it doesn't shadow primary|mohseries
        _add_cal(
            self.db,
            "calendar:primary:ev-2",
            title="Mohona Standup",
            ts="2026-12-16T09:00:00Z",
            thread_id="mohseries",
            description="Standard standup",
            attendee_records=[{"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "accepted"}],
            attendee_count=2,
        )
        s2 = meeting_briefs.build_meeting_briefs(self.db, self.cfg, now=NOW)
        self.assertEqual(s2["deleted"], 1)
        self.assertEqual(set(_get_briefs(self.db).keys()), {"primary|mohseries"})


class HardEdgesAndDirectoryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = WorkspaceDB(self.root / "w.db", self.root / "backups")
        self.cfg = _base_config()
        localtime.set_timezone("Asia/Dhaka")

    def test_edge1_series_provenance_done_since_last_and_work_non_rsvp_filters(self):
        # Prior occurrence at 2026-12-11T05:00:00Z (= 11:00+06:00)
        _add_cal(self.db, "calendar:primary:ev-prev", title="Mohona Standup", ts="2026-12-11T05:00:00Z", thread_id="mohseries")
        _add_cal(self.db, "calendar:primary:ev-next", title="Mohona Standup", ts="2026-12-15T05:00:00Z", thread_id="mohseries")
        # Declined and marker events in window must be excluded
        _add_cal(self.db, "calendar:primary:ev-declined", title="Declined Sync", ts="2026-12-15T06:00:00Z", my_rsvp="declined")
        _add_cal(self.db, "calendar:primary:ev-ooo", title="Out of Office", ts="2026-12-15T07:00:00Z", event_type="outOfOffice")

        _add_transcript(
            self.db, "tr-11", "Mohona Standup - 2026/12/11",
            extracted_yaml=json.dumps({"meeting_date": "2026-12-11", "summary": "Discussed WIF rollout."}),
            calendar_series_id="primary|mohseries",
        )
        # Open work task linked via evidence calendar_series_id
        _add_task(
            self.db, "T-001", "Verify WIF on UAT", project="MOH", requester="Ishmamur",
            sources=["transcript:tr-11"],
            evidence=[{"source": "transcript:tr-11", "who": "Ishmamur", "quote": "Ishmamur: Can you verify WIF?", "calendar_series_id": "primary|mohseries"}],
        )
        # Personal task & RSVP task linked to same series MUST be excluded
        _add_task(self.db, "T-002", "Personal errand", scope="personal", sources=["transcript:tr-11"])
        _add_task(self.db, "T-003", "RSVP: Mohona Standup", kind="rsvp", source_id="rsvp:mohseries", sources=["transcript:tr-11"])
        # Done since last: completed after 05:00Z using +06:00 offset (12:00+06:00 == 06:00Z > 05:00Z)
        _add_task(
            self.db, "T-004", "Deploy WIF config", status="completed", outcome="Deployed to UAT",
            completed_at="2026-12-11T12:00:00+06:00", sources=["transcript:tr-11"],
        )
        # Completed BEFORE prev occurrence (10:00+06:00 == 04:00Z < 05:00Z) -> must NOT appear
        _add_task(
            self.db, "T-005", "Old completed item", status="completed",
            completed_at="2026-12-11T10:00:00+06:00", sources=["transcript:tr-11"],
        )
        # Cancelled after prev occurrence -> NEVER in done_since_last
        _add_task(
            self.db, "T-006", "Cancelled item", status="cancelled",
            completed_at="2026-12-12T10:00:00Z", sources=["transcript:tr-11"],
        )
        # Open waiting note and info note linked to series
        _add_note(self.db, "W-001", "waiting", "Push Mohona 104", who="Adib", sources=["transcript:tr-11"])
        _add_note(self.db, "F-001", "announcement", "UAT freeze starts Thursday", sources=["transcript:tr-11"])

        meeting_briefs.build_meeting_briefs(self.db, self.cfg, now=NOW)
        briefs = _get_briefs(self.db)
        self.assertEqual(set(briefs.keys()), {"primary|mohseries"})
        b = briefs["primary|mohseries"]["brief"]
        self.assertEqual(b["project"], "MOH")
        self.assertEqual(b["prev_occurrence_at"], "2026-12-11T05:00:00Z")
        self.assertEqual(b["series_meeting_ids"], ["tr-11"])
        self.assertEqual([t["id"] for t in b["open_tasks"]], ["T-001"])
        self.assertEqual(b["open_tasks"][0]["edge"], "series")
        self.assertIn("Can you verify WIF?", b["open_tasks"][0]["quote"])
        self.assertEqual([d["id"] for d in b["done_since_last"]], ["T-004"])
        self.assertEqual([w["id"] for w in b["waiting_on_others"]], ["W-001"])
        self.assertEqual([n["id"] for n in b["notes"]], ["F-001"])

    def test_edge1_prev_occurrence_falls_back_to_latest_transcript_date_when_prior_cal_aged_out(self):
        _add_cal(self.db, "calendar:primary:ev-next", title="Mohona Standup", ts="2026-12-15T05:00:00Z", thread_id="mohseries")
        _add_transcript(
            self.db, "tr-old", "Mohona Standup - 2026/12/04",
            extracted_yaml=json.dumps({"meeting_date": "2026-12-04", "summary": "Older."}),
            calendar_series_id="primary|mohseries",
        )
        _add_task(
            self.db, "T-010", "Finished after Dec 4", status="completed",
            completed_at="2026-12-05T10:00:00Z", sources=["transcript:tr-old"],
        )
        meeting_briefs.build_meeting_briefs(self.db, self.cfg, now=NOW)
        b = _get_briefs(self.db)["primary|mohseries"]["brief"]
        self.assertEqual(b["prev_occurrence_at"], "2026-12-04T00:00:00Z")
        self.assertEqual([d["id"] for d in b["done_since_last"]], ["T-010"])

    def test_edge2_directory_resolution_prefix_ambiguity_and_small_vs_large_calls(self):
        # Gmail builds email <-> display name mappings (including Md. prefix and ambiguous first name "Tanvir")
        self.db.upsert_raw_item(
            source_key="gmail:m1",
            source_type="gmail",
            item_timestamp="2026-12-10T09:00:00Z",
            modified_token="1",
            payload={
                "from": "Md. Rafiqul Islam <rafiq@acme.test>",
                "to": "Tanvir Ahmed <tanvir.a@acme.test>, Ehsanul Haque <ehsan@acme.test>",
                "cc": "Tanvir Hossain <tanvir.h@acme.test>, Bo Li <bo@acme.test>",
            },
            mark_unprocessed=False,
        )
        # Chat users adds single-word & multi-word teammate names
        self.db.set_sync_value("chat_users", json.dumps({"users/1": "Ishmamur Rahman", "users/2": "Tanvir"}))
        self.cfg["chat"]["user_name_overrides"] = {"users/3": "Dr. Nusrat Jahan"}

        # Small call (other_count <= 5): organizer is non-self Rafiq (email only in organizer_email), attendee is Tanvir Ahmed + Bo Li
        _add_cal(
            self.db,
            "calendar:primary:ev-small",
            title="1:1 Catchup",
            ts="2026-12-15T10:00:00Z",
            organizer="rafiq@acme.test",
            organizer_email="rafiq@acme.test",
            attendee_records=[
                {"name": "Ehsanul Haque", "email": "ehsan@acme.test", "status": "accepted", "self": True},
                {"name": "Tanvir Ahmed", "email": "tanvir.a@acme.test", "status": "accepted"},
                {"name": "Bo Li", "email": "bo@acme.test", "status": "accepted"},
                {"name": "Dr. Nusrat Jahan", "email": "nusrat@acme.test", "status": "accepted"},
            ],
            attendee_count=5,
        )
        # Tasks testing every resolution rule:
        # 1. Matches Rafiq via organizer_email -> Gmail "Md. Rafiqul Islam" -> unambiguous first name "Rafiqul" (Md. stripped!)
        _add_task(self.db, "T-101", "Send API spec to Rafiqul", project="General", requester="Rafiqul")
        # 2. "Md." alone must NEVER match
        _add_task(self.db, "T-102", "Prefix-only requester", project="General", requester="Md.")
        # 3. Ambiguous first name "Tanvir" must NOT match Tanvir Ahmed
        _add_task(self.db, "T-103", "Ambiguous first name ask", project="General", requester="Tanvir")
        # 4. Exact full name "Tanvir Ahmed" MUST match
        _add_task(self.db, "T-104", "Exact full name ask", project="General", waiting_on_me="Tanvir Ahmed")
        # 5. Short token <3 chars ("Bo") must NOT match by first name, but full name "Bo Li" MUST match
        _add_task(self.db, "T-105", "Short first name ask", project="General", requester="Bo")
        _add_task(self.db, "T-106", "Short first name with full name", project="General", requester="Bo Li")
        # 6. Dr. prefix stripped -> "Nusrat" matches Dr. Nusrat Jahan
        _add_note(self.db, "W-101", "waiting", "Share design review notes", who="Nusrat")
        # 7. Self requester must NEVER match
        _add_task(self.db, "T-107", "Self task", project="General", requester="Ehsanul Haque")

        # Large call (>5 other attendees) for Project Mohona: only project-matched or Edge 3 ref-matched tasks allowed
        _add_cal(
            self.db,
            "calendar:primary:ev-large",
            title="Project Mohona All-Hands",
            ts="2026-12-15T12:00:00Z",
            attendee_records=[
                {"name": "Ehsanul Haque", "email": "ehsan@acme.test", "status": "accepted", "self": True},
                {"name": "Md. Rafiqul Islam", "email": "rafiq@acme.test", "status": "accepted"},
                {"name": "A", "email": "a@acme.test", "status": "accepted"},
                {"name": "B", "email": "b@acme.test", "status": "accepted"},
                {"name": "C", "email": "c@acme.test", "status": "accepted"},
                {"name": "D", "email": "d@acme.test", "status": "accepted"},
                {"name": "E", "email": "e@acme.test", "status": "accepted"},
            ],
            attendee_count=7,
        )
        # Omitted attendees (attendee_count=None / attendeesOmitted=True or calendar.py's self-only omitted payload) treated as large (>5)
        _add_cal(
            self.db,
            "calendar:primary:ev-omitted",
            title="Project Mohona Demo",
            ts="2026-12-15T14:00:00Z",
            attendee_records=[
                {"name": "Md. Rafiqul Islam", "email": "rafiq@acme.test", "status": "accepted"},
            ],
            attendees_omitted=True,
        )
        # Calendar.py omits attendee_count and keeps only self + organizer when attendeesOmitted=True on first sync
        _add_cal(
            self.db,
            "calendar:primary:ev-omitted-calpy",
            title="Project Mohona Townhall",
            ts="2026-12-15T15:00:00Z",
            organizer="Md. Rafiqul Islam",
            organizer_email="rafiq@acme.test",
            attendee_records=[
                {"name": "Ehsanul Haque", "email": "ehsan@acme.test", "status": "accepted", "self": True},
            ],
        )
        # Pre-PR1 legacy 1:1 event (no attendee_count, only legacy attendees strings) stays small call (<=5)
        _add_cal(
            self.db,
            "calendar:primary:ev-legacy-small",
            title="Quick Sync",
            ts="2026-12-15T16:00:00Z",
            attendees=["Ehsanul Haque (accepted)", "Md. Rafiqul Islam (accepted)"],
        )
        _add_task(self.db, "T-108", "Mohona deployment signoff", project="MOH", requester="Rafiqul")

        meeting_briefs.build_meeting_briefs(self.db, self.cfg, now=NOW)
        briefs = _get_briefs(self.db)

        small_open = {t["id"] for t in briefs["calendar:primary:ev-small"]["brief"]["open_tasks"]}
        self.assertEqual(small_open, {"T-101", "T-104", "T-106", "T-108"})
        self.assertEqual([w["id"] for w in briefs["calendar:primary:ev-small"]["brief"]["waiting_on_others"]], ["W-101"])

        # Large & omitted calls keep MOH task T-108 for Rafiqul, drop General task T-101
        self.assertEqual([t["id"] for t in briefs["calendar:primary:ev-large"]["brief"]["open_tasks"]], ["T-108"])
        self.assertEqual([t["id"] for t in briefs["calendar:primary:ev-omitted"]["brief"]["open_tasks"]], ["T-108"])
        self.assertEqual([t["id"] for t in briefs["calendar:primary:ev-omitted-calpy"]["brief"]["open_tasks"]], ["T-108"])
        # Pre-PR1 legacy small 1:1 matches both General T-101 and MOH T-108
        self.assertEqual({t["id"] for t in briefs["calendar:primary:ev-legacy-small"]["brief"]["open_tasks"]}, {"T-101", "T-108"})

    def test_edge3_description_jira_and_github_refs_intersect_tracked_tasks(self):
        _add_cal(
            self.db,
            "calendar:primary:ev-refs",
            title="Release Triage",
            ts="2026-12-15T11:00:00Z",
            description="Review https://acme.atlassian.net/browse/MOH-77 and https://github.com/acme/web/pull/412 before deploy.",
            attendee_count=10,
        )
        _add_task(self.db, "T-201", "Fix MOH-77 token expiry", project="MOH", source_id="jira:https://acme.atlassian.net/browse/MOH-77", refs=["https://acme.atlassian.net/browse/MOH-77"])
        _add_task(self.db, "T-202", "Review PR 412", project="MOH", kind="review", source_id="review:acme/web#412", refs=["acme/web#412"])
        _add_task(self.db, "T-203", "Unrelated Jira ticket", project="MOH", source_id="jira:MOH-88", refs=["MOH-88"])

        meeting_briefs.build_meeting_briefs(self.db, self.cfg, now=NOW)
        b = _get_briefs(self.db)["calendar:primary:ev-refs"]["brief"]
        self.assertEqual({t["id"] for t in b["open_tasks"]}, {"T-201", "T-202"})
        self.assertTrue(all(t["edge"] == "ref" for t in b["open_tasks"]))

    def test_edge4_strict_adhoc_fallback_caps_tasks_and_title_matched_meetings_only(self):
        # Brand-new ad-hoc meeting with >=2 distinct non-generic topic terms ("billing", "migration") and no hard edges
        _add_cal(self.db, "calendar:primary:ev-adhoc", title="Billing Migration Dry Run", ts="2026-12-15T15:00:00Z", attendee_count=2)
        # Single-topic meeting (only 1 non-generic term after removing project + meeting-type + self) -> must NOT trigger fallback
        _add_cal(self.db, "calendar:primary:ev-generic", title="Project Mohona Ehsan Sync Billing", ts="2026-12-15T16:00:00Z", attendee_count=2)

        for i in range(1, 6):
            _add_task(self.db, f"T-30{i}", f"Billing migration step {i}", project="General")
        _add_task(self.db, "T-399", "Billing only single term", project="General")
        _add_task(self.db, "T-398", "Personal billing migration dry run", scope="personal")

        # Past transcripts: 3 title-matched (>=2 topic terms) + 1 body-only match (title has 0/1 term)
        _add_transcript(
            self.db, "tr-m1", "Billing Migration Dry Run - 2026/12/10",
            extracted_yaml=json.dumps({"meeting_date": "2026-12-10", "summary": "First dry run."}),
        )
        _add_transcript(
            self.db, "tr-m2", "Billing Migration Readiness - 2026/12/08",
            extracted_yaml=json.dumps({"meeting_date": "2026-12-08", "summary": "Readiness check."}),
        )
        _add_transcript(
            self.db, "tr-m3", "Billing Migration Kickoff - 2026/12/02",
            extracted_yaml=json.dumps({"meeting_date": "2026-12-02", "summary": "Kickoff."}),
        )
        _add_transcript(
            self.db, "tr-body-only", "General Engineering Standup - 2026/12/12",
            extracted_yaml=json.dumps({"meeting_date": "2026-12-12", "summary": "Mentioned billing migration dry run briefly."}),
        )

        meeting_briefs.build_meeting_briefs(self.db, self.cfg, now=NOW)
        briefs = _get_briefs(self.db)

        adhoc = briefs["calendar:primary:ev-adhoc"]["brief"]
        self.assertEqual(len(adhoc["open_tasks"]), 3)
        self.assertTrue(all(t["edge"] == "adhoc" for t in adhoc["open_tasks"]))
        self.assertNotIn("T-399", {t["id"] for t in adhoc["open_tasks"]})
        self.assertNotIn("T-398", {t["id"] for t in adhoc["open_tasks"]})
        # Strictly <=2 multi-term TITLE-matched past meetings; body-only standup excluded
        self.assertEqual(adhoc["related_meeting_ids"], ["tr-m1", "tr-m2"])

        # Generic 1-topic event must NOT trigger Edge 4
        generic = briefs["calendar:primary:ev-generic"]["brief"]
        self.assertEqual(generic["open_tasks"], [])
        self.assertEqual(generic["related_meeting_ids"], [])


class BatchedAICurationAndIsolationTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = WorkspaceDB(self.root / "w.db", self.root / "backups")
        self.cfg = _base_config()
        localtime.set_timezone("Asia/Dhaka")

    def test_ai_validation_strips_invented_ids_and_keeps_deterministic_on_per_meeting_failure(self):
        # Two eligible meetings within 48h
        _add_cal(
            self.db, "calendar:primary:ev-a", title="Sync A", ts="2026-12-14T14:00:00Z",
            attendee_records=[{"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "accepted"}],
            attendee_count=2,
        )
        _add_cal(
            self.db, "calendar:primary:ev-b", title="Sync B", ts="2026-12-14T16:00:00Z",
            attendee_records=[{"name": "Adib Hasan", "email": "adib@acme.test", "status": "accepted"}],
            attendee_count=2,
        )
        _add_task(self.db, "T-001", "Task A1", requester="Ishmamur Rahman")
        _add_task(self.db, "T-002", "Task A2", requester="Ishmamur Rahman")
        _add_task(self.db, "T-003", "Task B1", requester="Adib Hasan")
        _add_task(self.db, "T-004", "Task B2", requester="Adib Hasan")

        def reply(data, _n):
            return {
                "briefs": [
                    {
                        "brief_key": "calendar:primary:ev-a",
                        "prep_bullets": [
                            {"text": "Check Task A1 with Ishmamur", "refs": ["T-001", "T-999", "T-003"]},
                            {"text": "Confirm Task A2 timeline", "refs": ["T-002"]},
                        ],
                        "open_tasks": [
                            {"id": "T-001", "reason": "Direct blocker"},
                            {"id": "T-999", "reason": "Hallucinated ID"},
                            {"id": "T-003", "reason": "Borrowed from Sync B"},
                        ],
                        "waiting_on_others": [],
                    },
                    {
                        # Fails validation: only 1 valid bullet (needs >=2)
                        "brief_key": "calendar:primary:ev-b",
                        "prep_bullets": [
                            {"text": "Only bogus ref", "refs": ["T-999"]},
                            {"text": "One valid bullet", "refs": ["T-003"]},
                        ],
                        "open_tasks": [{"id": "T-003", "reason": "Valid"}],
                        "waiting_on_others": [],
                    },
                ]
            }

        ai = _FakeAIClient(reply)
        stats = meeting_briefs.build_meeting_briefs(self.db, self.cfg, ai_client=ai, now=NOW)
        self.assertEqual(stats["ai_curated"], 1)
        # Prompt includes inline JSON SHAPE for OpenAI-compat / xAI compatibility
        self.assertIn("JSON SHAPE", ai.calls[0]["prompt"])

        briefs = _get_briefs(self.db)
        a = briefs["calendar:primary:ev-a"]
        self.assertEqual(a["mode"], "ai")
        self.assertEqual(a["brief"]["prep_bullets"][0]["refs"], ["T-001"])  # T-999 & T-003 stripped!
        self.assertEqual({t["id"] for t in a["brief"]["open_tasks"]}, {"T-001", "T-002"})  # T-002 kept because cited

        b = briefs["calendar:primary:ev-b"]
        self.assertEqual(b["mode"], "deterministic")
        self.assertEqual(b["brief"]["prep_bullets"], [])
        self.assertEqual({t["id"] for t in b["brief"]["open_tasks"]}, {"T-003", "T-004"})

    def test_small_context_model_chunks_into_multiple_batches_and_skips_beyond_48h(self):
        for i in range(1, 5):
            _add_cal(
                self.db,
                f"calendar:primary:ev-{i}",
                title=f"Review {i}",
                ts=(NOW + timedelta(hours=4 * i)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                description=f"Details for meeting {i}: " + ("context " * 40),
                attendee_records=[{"name": f"Person{i} Full", "email": f"p{i}@acme.test", "status": "accepted"}],
                attendee_count=2,
            )
            _add_task(self.db, f"T-4{i}1", f"First ask for meeting {i}", requester=f"Person{i} Full")
            _add_task(self.db, f"T-4{i}2", f"Second ask for meeting {i}", requester=f"Person{i} Full")
        # Event > 48h away (within 7d) must get deterministic brief but NOT AI curation
        _add_cal(
            self.db,
            "calendar:primary:ev-far",
            title="Far Review",
            ts=(NOW + timedelta(days=5)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            attendee_records=[{"name": "Person1 Full", "email": "p1@acme.test", "status": "accepted"}],
            attendee_count=2,
        )

        def reply(data, _n):
            return {
                "briefs": [
                    {
                        "brief_key": m["brief_key"],
                        "prep_bullets": [
                            {"text": f"Check {m['candidate_open_tasks'][0]['id']}", "refs": [m["candidate_open_tasks"][0]["id"]]},
                            {"text": f"Check {m['candidate_open_tasks'][1]['id']}", "refs": [m["candidate_open_tasks"][1]["id"]]},
                        ],
                        "open_tasks": [{"id": t["id"], "reason": "Relevant"} for t in m["candidate_open_tasks"]],
                        "waiting_on_others": [],
                    }
                    for m in data["meetings"]
                ]
            }

        # Tiny 16K/2K output budget forces auto-splitting across batches (max ~2 meetings/batch)
        ai = _FakeAIClient(reply, chunk_input=16_000, chunk_output=1_600)
        stats = meeting_briefs.build_meeting_briefs(self.db, self.cfg, ai_client=ai, now=NOW)
        self.assertGreaterEqual(len(ai.calls), 2)
        self.assertEqual(stats["ai_curated"], 4)
        briefs = _get_briefs(self.db)
        self.assertEqual(briefs["calendar:primary:ev-far"]["mode"], "deterministic")
        self.assertEqual(briefs["calendar:primary:ev-1"]["mode"], "ai")

    def test_ai_quota_and_runtime_errors_never_raise_and_preserve_deterministic_briefs(self):
        _add_cal(
            self.db, "calendar:primary:ev-q", title="Standup", ts="2026-12-14T12:00:00Z",
            attendee_records=[{"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "accepted"}],
            attendee_count=2,
        )
        _add_task(self.db, "T-001", "Ask 1", requester="Ishmamur Rahman")
        _add_task(self.db, "T-002", "Ask 2", requester="Ishmamur Rahman")

        for exc in (DailyLimitReached("quota"), RuntimeError("503"), ValueError("unexpected")):
            with redirect_stdout(io.StringIO()):
                stats = meeting_briefs.build_meeting_briefs(
                    self.db, self.cfg, ai_client=_FakeAIClient(lambda _d, _n, e=exc: e), now=NOW
                )
            self.assertEqual(stats["ai_curated"], 0)
            row = _get_briefs(self.db)["calendar:primary:ev-q"]
            self.assertEqual(row["mode"], "deterministic")
            self.assertEqual({t["id"] for t in row["brief"]["open_tasks"]}, {"T-001", "T-002"})


class RefreshAndAppIntegrationTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_refresh_sources_only_writes_deterministic_briefs_with_zero_ai_calls(self):
        remote = workspace(self.root)
        self.addCleanup(remote.conn.close)
        run_id = "11111111-1111-1111-1111-111111111111"
        remote.execute(
            "INSERT INTO runs(id, trigger, state, created_at, ai_mode) VALUES (?, 'web', 'queued', 'now', 'sources_only')",
            (run_id,),
        )
        remote.execute(
            "INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, 'now')",
            (json.dumps({name: {"enabled": False} for name in ("gmail", "calendar", "drive_transcripts", "chat", "jira", "github")}),),
        )
        soon = (datetime.now(timezone.utc) + timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%SZ")

        def fake_sync(wdb, _cfg, **_kw):
            _add_cal(
                wdb, "calendar:primary:ev-soon", title="Mohona Standup", ts=soon, thread_id="mohseries",
                attendee_records=[{"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "accepted"}],
                attendee_count=2,
            )
            _add_task(wdb, "T-001", "Check WIF", requester="Ishmamur Rahman")
            _add_task(wdb, "T-002", "Send notes", requester="Ishmamur Rahman")
            return set()

        run_id, gen = refresh.claim(remote, run_id, False, sources_only=True)
        job = refresh.Job(remote, run_id, gen, refresh.Log(False, io.StringIO()), self.root)
        with mock.patch("app.run_all_syncs", side_effect=fake_sync), \
                mock.patch("jobs.discover.discover", return_value={}), \
                mock.patch("jobs.broker.fetch_ai_routes", side_effect=AssertionError("AI must not run")):
            state = job.run()
        self.assertEqual(state, "succeeded")
        rows = remote.execute("SELECT brief_key, mode, brief_json FROM meeting_briefs")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["brief_key"], "primary|mohseries")
        self.assertEqual(rows[0]["mode"], "deterministic")
        self.assertEqual({t["id"] for t in json.loads(rows[0]["brief_json"])["open_tasks"]}, {"T-001", "T-002"})

    def test_refresh_ai_curation_failure_does_not_degrade_run_status(self):
        remote = workspace(self.root)
        self.addCleanup(remote.conn.close)
        run_id = "22222222-2222-2222-2222-222222222222"
        remote.execute(
            "INSERT INTO runs(id, trigger, state, created_at, ai_mode) VALUES (?, 'web', 'queued', 'now', 'legacy')",
            (run_id,),
        )
        remote.execute(
            "INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, 'now')",
            (json.dumps({name: {"enabled": False} for name in ("gmail", "calendar", "drive_transcripts", "chat", "jira", "github")}),),
        )
        soon = (datetime.now(timezone.utc) + timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%SZ")

        def fake_sync(wdb, _cfg, **_kw):
            _add_cal(
                wdb, "calendar:primary:ev-soon", title="Mohona Standup", ts=soon, thread_id="mohseries",
                attendee_records=[{"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "accepted"}],
                attendee_count=2,
            )
            _add_task(wdb, "T-001", "Check WIF", requester="Ishmamur Rahman")
            _add_task(wdb, "T-002", "Send notes", requester="Ishmamur Rahman")
            return set()

        failing_client = _FakeAIClient(lambda _d, _n: RuntimeError("503 during brief curation"))
        routes = {
            "stages": {
                "transcript_extraction": {"preset_name": "P", "routes": [{"provider": "deepseek", "protocol": "chat_completions", "model": "m", "api_key": "k"}]},
                "task_note_extraction": {"preset_name": "P", "routes": [{"provider": "deepseek", "protocol": "chat_completions", "model": "m", "api_key": "k"}]},
                "evidence_review": {"preset_name": "P", "routes": [{"provider": "deepseek", "protocol": "chat_completions", "model": "m", "api_key": "k"}]},
            }
        }
        run_id, gen = refresh.claim(remote, run_id, False)
        job = refresh.Job(remote, run_id, gen, refresh.Log(False, io.StringIO()), self.root)
        env = {"BRIEFING_API_URL": "https://briefing.example.com", "BRIEFING_JOB_KEY": "wbj_test"}
        with mock.patch.dict("os.environ", env, clear=False), \
                mock.patch("app.run_all_syncs", side_effect=fake_sync), \
                mock.patch("jobs.discover.discover", return_value={}), \
                mock.patch("jobs.broker.fetch_ai_routes", return_value=routes), \
                mock.patch("jobs.broker.build_stage_client", return_value=failing_client):
            state = job.run()
        self.assertEqual(state, "succeeded")
        self.assertEqual(job.sources["ai"]["state"], "ok")
        rows = remote.execute("SELECT brief_key, mode FROM meeting_briefs")
        self.assertEqual(rows, [{"brief_key": "primary|mohseries", "mode": "deterministic"}])

    def test_app_cmd_page_builds_deterministic_briefs_without_ai(self):
        db = WorkspaceDB(self.root / "local.db", self.root / "backups")
        cfg = {
            **_base_config(),
            "storage": {
                "db_path": str(self.root / "local.db"),
                "backup_dir": str(self.root / "backups"),
                "briefing_dir": str(self.root / "briefings"),
                "transcripts_dir": str(self.root / "transcripts"),
            },
        }
        soon = (datetime.now(timezone.utc) + timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%SZ")
        _add_cal(
            db, "calendar:primary:ev-cli", title="Mohona Standup", ts=soon, thread_id="mohseries",
            attendee_records=[{"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "accepted"}],
            attendee_count=2,
        )
        _add_task(db, "T-001", "Check WIF", requester="Ishmamur Rahman")
        args = SimpleNamespace(no_sync=True)
        with redirect_stdout(io.StringIO()):
            app.cmd_page(args, cfg, db)
        briefs = _get_briefs(db)
        self.assertIn("primary|mohseries", briefs)
        self.assertEqual(briefs["primary|mohseries"]["mode"], "deterministic")

    def test_refresh_unassigned_ai_and_quota_exhaustion_still_write_deterministic_briefs(self):
        unassigned_dir = self.root / "unassigned"
        unassigned_dir.mkdir(parents=True, exist_ok=True)
        remote = workspace(unassigned_dir)
        self.addCleanup(remote.conn.close)
        run_id = "33333333-3333-3333-3333-333333333333"
        remote.execute(
            "INSERT INTO runs(id, trigger, state, created_at, ai_mode) VALUES (?, 'web', 'queued', 'now', 'legacy')",
            (run_id,),
        )
        remote.execute(
            "INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, 'now')",
            (json.dumps({name: {"enabled": False} for name in ("gmail", "calendar", "drive_transcripts", "chat", "jira", "github")}),),
        )
        soon = (datetime.now(timezone.utc) + timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%SZ")

        def fake_sync(wdb, _cfg, **_kw):
            _add_cal(
                wdb, "calendar:primary:ev-u", title="Mohona Standup", ts=soon, thread_id="mohseries",
                attendee_records=[{"name": "Ishmamur Rahman", "email": "ishmamur@acme.test", "status": "accepted"}],
                attendee_count=2,
            )
            _add_task(wdb, "T-001", "Check WIF", requester="Ishmamur Rahman")
            return set()

        run_id, gen = refresh.claim(remote, run_id, False)
        job = refresh.Job(remote, run_id, gen, refresh.Log(False, io.StringIO()), self.root / "unassigned")
        with mock.patch.dict("os.environ", {"BRIEFING_API_URL": "", "BRIEFING_JOB_KEY": ""}, clear=False), \
                mock.patch("app.run_all_syncs", side_effect=fake_sync), \
                mock.patch("jobs.discover.discover", return_value={}):
            state = job.run()
        self.assertEqual(state, "partial")  # AI not configured
        self.assertEqual(job.sources["ai"]["state"], "not_configured")
        rows = remote.execute("SELECT brief_key, mode FROM meeting_briefs")
        self.assertEqual(rows, [{"brief_key": "primary|mohseries", "mode": "deterministic"}])

    def test_ai_eligible_with_one_candidate_plus_last_session_open_question_and_last_meeting_ref(self):
        db = WorkspaceDB(self.root / "onecand.db", self.root / "backups_onecand")
        cfg = _base_config()
        _add_cal(db, "calendar:primary:ev-prev", title="Mohona Standup", ts="2026-12-11T05:00:00Z", thread_id="mohseries")
        _add_cal(db, "calendar:primary:ev-next", title="Mohona Standup", ts="2026-12-15T05:00:00Z", thread_id="mohseries")
        _add_transcript(
            db, "tr-11", "Mohona Standup - 2026/12/11",
            extracted_yaml=json.dumps({
                "meeting_date": "2026-12-11",
                "summary": "Reviewed WIF rollout.",
                "open_questions": ["Should we enable fallback auth on UAT?"],
            }),
            calendar_series_id="primary|mohseries",
        )
        _add_task(
            db, "T-001", "Verify WIF on UAT", project="MOH",
            sources=["transcript:tr-11"],
            evidence=[{"source": "transcript:tr-11", "calendar_series_id": "primary|mohseries"}],
        )
        ai = _FakeAIClient(
            lambda data, _n: {
                "briefs": [{
                    "brief_key": "primary|mohseries",
                    "prep_bullets": [
                        {"text": "Confirm WIF UAT verification status", "refs": ["T-001"]},
                        {"text": "Decide whether to enable fallback auth on UAT", "refs": ["last_meeting"]},
                    ],
                    "open_tasks": [{"id": "T-001", "reason": "Carried over from Dec 11 standup"}],
                    "waiting_on_others": [],
                }]
            }
        )
        stats = meeting_briefs.build_meeting_briefs(db, cfg, ai_client=ai, now=NOW)
        self.assertEqual(stats["ai_curated"], 1)
        b = _get_briefs(db)["primary|mohseries"]
        self.assertEqual(b["mode"], "ai")
        self.assertEqual(b["brief"]["prep_bullets"][1]["refs"], ["last_meeting"])

    def test_deterministic_caps_enforced_for_open_waiting_done_and_notes(self):
        db = WorkspaceDB(self.root / "caps.db", self.root / "backups_caps")
        cfg = _base_config()
        _add_cal(db, "calendar:primary:ev-prev", title="Mohona Standup", ts="2026-12-11T05:00:00Z", thread_id="mohseries")
        _add_cal(db, "calendar:primary:ev-next", title="Mohona Standup", ts="2026-12-15T05:00:00Z", thread_id="mohseries")
        _add_transcript(
            db, "tr-11", "Mohona Standup - 2026/12/11",
            extracted_yaml=json.dumps({"meeting_date": "2026-12-11", "summary": "Busy session."}),
            calendar_series_id="primary|mohseries",
        )
        for i in range(1, 12):
            _add_task(db, f"T-{i:03d}", f"Open task {i}", sources=["transcript:tr-11"])
        for i in range(1, 8):
            _add_note(db, f"W-{i:03d}", "waiting", f"Waiting item {i}", who="Adib", sources=["transcript:tr-11"])
        for i in range(1, 8):
            _add_task(
                db, f"T-2{i:02d}", f"Done task {i}", status="completed",
                completed_at=f"2026-12-12T0{i}:00:00Z", sources=["transcript:tr-11"],
            )
        for i in range(1, 6):
            _add_note(db, f"F-{i:03d}", "announcement", f"Note {i}", sources=["transcript:tr-11"])

        meeting_briefs.build_meeting_briefs(db, cfg, now=NOW)
        b = _get_briefs(db)["primary|mohseries"]["brief"]
        self.assertEqual(len(b["open_tasks"]), 8)
        self.assertEqual(len(b["waiting_on_others"]), 5)
        self.assertEqual(len(b["done_since_last"]), 5)
        self.assertEqual(len(b["notes"]), 3)


if __name__ == "__main__":
    unittest.main()
