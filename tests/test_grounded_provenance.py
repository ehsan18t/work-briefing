"""Phase 1 tests: Grounded Task Provenance, series linking, review enrichment, and pre-0019 safety."""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app
from connectors.calendar import sync_calendar
from core import extract, groups, meeting_links, prompts, review
from core.db import WorkspaceDB
from jobs import admin, migrate, refresh, snapshot
from test_briefing import Base, iso
from test_hosted import FakeHrana, add_task, workspace


def _workspace_pre_0019(tmp: Path) -> FakeHrana:
    tmp.mkdir(parents=True, exist_ok=True)
    db = FakeHrana(tmp / "pre0019.db")
    db.execute(
        "CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)"
    )
    for version, name, sql in migrate.files("workspace"):
        if version >= 19:
            continue
        stmts = [(s, ()) for s in migrate.statements(sql)]
        stmts.append(("INSERT INTO _migrations(version, name, applied_at) VALUES (?, ?, 'now')", (version, name)))
        db.transaction(stmts)
    return db


class SchemaAndPre0019Safety(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_init_schema_idempotent_fresh_and_pre_0019_and_reset_clears_meeting_briefs(self):
        # 1. Pre-0019 SQLite database upgraded by WorkspaceDB._init_schema()
        pre_path = self.root / "legacy.db"
        pre = FakeHrana(pre_path)
        for version, _, sql in migrate.files("workspace"):
            if version >= 19:
                continue
            for stmt in migrate.statements(sql):
                pre.execute(stmt)
        add_task(pre, "T-001", "Legacy work task")
        add_task(pre, "T-002", "Legacy personal task", scope="personal")
        pre.conn.close()

        wdb = WorkspaceDB(pre_path, self.root / "backups")
        wdb._init_schema()  # Second call must be a clean no-op.

        with wdb.connect() as conn:
            task_cols = {r["name"] for r in conn.execute("PRAGMA table_info(tasks)")}
            note_cols = {r["name"] for r in conn.execute("PRAGMA table_info(notes)")}
            tr_cols = {r["name"] for r in conn.execute("PRAGMA table_info(transcripts)")}
            indexes = {r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='index'")}
            tables = {r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            self.assertIn("evidence_json", task_cols)
            self.assertIn("evidence_json", note_cols)
            self.assertIn("calendar_series_id", tr_cols)
            self.assertIn("meeting_briefs", tables)
            self.assertTrue(
                {"idx_transcripts_calendar_series", "idx_meeting_briefs_series", "idx_meeting_briefs_event"} <= indexes
            )
            conn.execute(
                "INSERT INTO meeting_briefs(brief_key, series_key, event_key, input_hash, mode, brief_json, generated_at, updated_at) "
                "VALUES ('primary|s1', 'primary|s1', 'calendar:primary:e1', 'h1', 'deterministic', '{}', 'now', 'now')"
            )

        tasks_by_id = {t["id"]: t for t in wdb.get_tasks()}
        self.assertEqual(tasks_by_id["T-001"]["evidence"], [])

        wdb.reset_tasks_for_rebuild(resolve_chat_role=lambda _c, _k: "work")
        with wdb.connect() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM meeting_briefs").fetchone()[0], 0)
            remaining = [r["id"] for r in conn.execute("SELECT id FROM tasks").fetchall()]
            self.assertEqual(remaining, ["T-002"])

    def test_pre_0019_snapshot_download_write_back_and_admin_import(self):
        remote = _workspace_pre_0019(self.root)
        self.addCleanup(remote.conn.close)
        add_task(remote, "T-001", "Existing task")
        remote.execute("UPDATE sync_state SET value = '2' WHERE key = 'next_task_seq'")

        local = self.root / "local.db"
        base = self.root / "base.db"
        counts = snapshot.download(remote, local)
        self.assertNotIn("meeting_briefs", counts)
        snapshot.copy(local, base)

        # Opening local with WorkspaceDB adds meeting_briefs + evidence_json locally; write_back must ignore them on pre-0019 remote.
        wdb = WorkspaceDB(local, self.root / "backups")
        with wdb.connect() as conn:
            conn.execute(
                "INSERT INTO meeting_briefs(brief_key, series_key, event_key, input_hash, mode, brief_json, generated_at, updated_at) "
                "VALUES ('primary|s1', 'primary|s1', 'e1', 'h', 'deterministic', '{}', 'now', 'now')"
            )
            conn.execute(
                "UPDATE tasks SET title = 'Updated title', evidence_json = '[{\"source\":\"chat:1\"}]' WHERE id = 'T-001'"
            )

        res = snapshot.write_back(remote, base, local)
        self.assertEqual(res.written.get("tasks"), 1)
        self.assertNotIn("meeting_briefs", res.written)
        self.assertEqual(remote.execute("SELECT title FROM tasks WHERE id = 'T-001'")[0]["title"], "Updated title")

        # admin.cmd_import against a fresh pre-0019 remote skips optional meeting_briefs cleanly.
        pre_import_remote = _workspace_pre_0019(self.root / "import_remote")
        self.addCleanup(pre_import_remote.conn.close)
        src_path = self.root / "import_src.db"
        src_wdb = WorkspaceDB(src_path, self.root / "backups_src")
        with src_wdb.connect() as conn:
            conn.execute(
                "INSERT INTO tasks(id, title, created_at, updated_at) VALUES ('T-002', 'Imported', 'now', 'now')"
            )
            conn.execute(
                "INSERT INTO meeting_briefs(brief_key, series_key, event_key, input_hash, mode, brief_json, generated_at, updated_at) "
                "VALUES ('primary|s2', 'primary|s2', 'e2', 'h2', 'deterministic', '{}', 'now', 'now')"
            )

        ctl = FakeHrana(self.root / "ctl.db")
        self.addCleanup(ctl.conn.close)
        for _, _, sql in migrate.files("control"):
            for stmt in migrate.statements(sql):
                ctl.execute(stmt)
        ctl.execute(
            "INSERT INTO users(id, email, name, db_name, db_url, created_at) VALUES ('u1', 'me@example.test', 'Me', 'wb-u-1', 'https://u1', 'now')"
        )
        fake_platform = mock.Mock()
        fake_platform.group_db.return_value = pre_import_remote
        ns = argparse.Namespace(email="me@example.test", db=str(src_path), config=None, usage=str(self.root / "missing.json"))
        buf = io.StringIO()
        with mock.patch.object(admin, "control", return_value=ctl), redirect_stdout(buf):
            admin.cmd_import(fake_platform, ns)
        self.assertIn("count check: OK", buf.getvalue())
        self.assertEqual(pre_import_remote.execute("SELECT title FROM tasks WHERE id = 'T-002'")[0]["title"], "Imported")

    def test_post_0019_snapshot_meeting_briefs_round_trip_and_collision_renumbering(self):
        remote = workspace(self.root)
        self.addCleanup(remote.conn.close)
        add_task(remote, "T-001", "Existing task")
        remote.execute("UPDATE sync_state SET value = '2' WHERE key = 'next_task_seq'")

        local = self.root / "local.db"
        base = self.root / "base.db"
        counts = snapshot.download(remote, local)
        self.assertEqual(counts["meeting_briefs"], 0)
        snapshot.copy(local, base)

        # Runner allocates T-002 and T-003 locally and cites them inside meeting_briefs.brief_json.
        brief_payload = {
            "version": 1,
            "project": "MOH",
            "prep_bullets": [
                {"text": "Confirm WIF on UAT and review rollout", "refs": ["T-001", "T-002"]},
                {"text": "Recap finished work", "refs": ["T-003"]},
            ],
            "open_tasks": [
                {"id": "T-001", "edge": "series", "reason": "Existing"},
                {"id": "T-002", "edge": "series", "reason": "From standup"},
            ],
            "done_since_last": [
                {"id": "T-003", "reason": "Completed since last standup"},
            ],
            "waiting_on_others": [{"id": "W-001", "edge": "attendee", "reason": "Promised"}],
        }
        with closing(sqlite3.connect(local)) as conn, conn:
            conn.execute("INSERT INTO tasks(id, title, created_at, updated_at) VALUES ('T-002', 'Runner open', 'x', 'x')")
            conn.execute("INSERT INTO tasks(id, title, status, created_at, updated_at) VALUES ('T-003', 'Runner done', 'completed', 'x', 'x')")
            conn.execute("UPDATE sync_state SET value = '4' WHERE key = 'next_task_seq'")
            conn.execute(
                "INSERT INTO meeting_briefs(brief_key, series_key, event_key, input_hash, mode, brief_json, generated_at, updated_at) "
                "VALUES ('primary|moh', 'primary|moh', 'calendar:primary:e1', 'hash1', 'ai', ?, 'now', 'now')",
                (json.dumps(brief_payload),),
            )

        # Concurrently, the website creates its own personal task taking T-002.
        add_task(remote, "T-002", "Personal errand", scope="personal")
        remote.execute("UPDATE sync_state SET value = '3' WHERE key = 'next_task_seq'")

        res = snapshot.write_back(remote, base, local)
        self.assertEqual(res.renumbered, [("T-002", "T-004")])
        self.assertEqual(res.written.get("meeting_briefs"), 1)

        stored_brief = json.loads(
            remote.execute("SELECT brief_json FROM meeting_briefs WHERE brief_key = 'primary|moh'")[0]["brief_json"]
        )
        self.assertEqual([t["id"] for t in stored_brief["open_tasks"]], ["T-001", "T-004"])
        self.assertEqual([t["id"] for t in stored_brief["done_since_last"]], ["T-003"])
        self.assertEqual(stored_brief["prep_bullets"][0]["refs"], ["T-001", "T-004"])
        self.assertEqual(stored_brief["prep_bullets"][1]["refs"], ["T-003"])
        # Verify the personal task at T-002 was NOT overwritten or referenced by the brief.
        self.assertEqual(remote.execute("SELECT title, scope FROM tasks WHERE id = 'T-002'")[0], {"title": "Personal errand", "scope": "personal"})
        self.assertEqual(remote.execute("SELECT title FROM tasks WHERE id = 'T-004'")[0]["title"], "Runner open")


class MeetingLinksTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = WorkspaceDB(self.root / "w.db", self.root / "backups")

    def _add_cal(
        self,
        source_key: str,
        *,
        thread_id: str | None,
        container: str = "primary",
        title: str = "Project Mohona Standup",
        start: str = "2026-12-11T11:00:00+06:00",
        ts: str = "2026-12-11T05:00:00Z",
        status: str = "confirmed",
        my_rsvp: str = "accepted",
        attached_doc_ids: list[str] | None = None,
    ) -> None:
        payload: dict = {"title": title, "start": start, "end": start, "status": status, "my_rsvp": my_rsvp}
        if attached_doc_ids is not None:
            payload["attached_doc_ids"] = attached_doc_ids
        self.db.upsert_raw_item(
            source_key=source_key,
            source_type="calendar",
            thread_id=thread_id,
            container=container,
            item_timestamp=ts,
            modified_token="1",
            payload=payload,
            mark_unprocessed=False,
        )

    def test_canonical_series_key_and_title_helpers_match_worker_ts(self):
        self.assertEqual(meeting_links.base_series_id("mohseries_R20261207T110000"), "mohseries")
        self.assertEqual(meeting_links.base_series_id("mohseries_R20261207T110000Z"), "mohseries")
        self.assertEqual(meeting_links.base_series_id(""), "")
        self.assertEqual(meeting_links.canonical_series_key("", "primary"), "")
        self.assertEqual(meeting_links.canonical_series_key("mohseries_R20261207T110000", "primary"), "primary|mohseries")
        self.assertEqual(meeting_links.canonical_series_key("mohseries", ""), "primary|mohseries")
        self.assertEqual(meeting_links.canonical_series_key("mohseries", "team@cal"), "team@cal|mohseries")
        ep_thread = "calendar@deadbeef:cafebabe:series:mohseries_R20261207T110000Z"
        self.assertEqual(
            meeting_links.canonical_series_key(ep_thread, "primary"),
            "calendar@deadbeef:cafebabe:series:mohseries",
        )
        self.assertEqual(
            meeting_links.strip_meeting_title_suffix("Project Mohona Standup – 2026/12/11 11:00 GMT+06:00 – Notes by Gemini"),
            "Project Mohona Standup",
        )
        self.assertEqual(
            meeting_links.normalize_meeting_title("Project_Mohona: Standup - 2026-12-11 - Notes by Gemini"),
            "project mohona standup",
        )

    def test_unique_ownership_split_recurrence_fallback_demotion_oneoff_and_backfill(self):
        # 1. Split recurrence series with unique doc attachment + pre-backfill occurrence without attached_doc_ids
        self._add_cal(
            "calendar:primary:e1", thread_id="mohseries", start="2026-12-04T11:00:00+06:00",
            ts="2026-12-04T05:00:00Z", attached_doc_ids=["doc-04"],
        )
        self._add_cal(
            "calendar:primary:e2", thread_id="mohseries_R20261207T110000", start="2026-12-11T11:00:00+06:00",
            ts="2026-12-11T05:00:00Z", attached_doc_ids=["doc-11", "doc-wrong-date"],
        )
        self._add_cal(
            "calendar:primary:e3", thread_id="mohseries_R20261207T110000", start="2026-12-09T11:00:00+06:00",
            ts="2026-12-09T05:00:00Z", attached_doc_ids=None,  # Pre-backfill occurrence
        )
        # 2. One-off event with unique doc attachment (must NEVER be stamped)
        self._add_cal(
            "calendar:primary:oneoff", thread_id=None, title="Ad-hoc Design Chat",
            start="2026-12-12T10:00:00Z", ts="2026-12-12T10:00:00Z", attached_doc_ids=["doc-oneoff"],
        )
        # 3. Competing title on same day (ambiguous fallback -> must NOT be stamped)
        self._add_cal(
            "calendar:primary:syncA", thread_id="seriesA", title="Weekly Sync",
            start="2026-12-10T09:00:00Z", ts="2026-12-10T09:00:00Z",
        )
        self._add_cal(
            "calendar:primary:syncB", thread_id="seriesB", title="Weekly Sync",
            start="2026-12-10T15:00:00Z", ts="2026-12-10T15:00:00Z",
        )

        # Insert transcripts (including already-bundled unchanged transcript to verify backfill)
        self.db.upsert_transcript("doc-04", "Project Mohona Standup - 2026/12/04 11:00 GMT+06:00 - Notes by Gemini", "2026-12-04T06:00:00Z", "raw")
        self.db.save_transcript_extraction("doc-04", "file_id: doc-04\nsummary: s\ndecisions: []\nmy_action_items: []\nwaiting_on_others: []\nopen_questions: []\n")
        with self.db.connect() as conn:
            conn.execute("UPDATE transcripts SET status = 'bundled' WHERE file_id = 'doc-04'")
        self.db.upsert_transcript("doc-11", "Project Mohona Standup - 2026/12/11 11:00 GMT+06:00 - Notes by Gemini", "2026-12-11T06:00:00Z", "raw")
        self.db.upsert_transcript("doc-wrong-date", "Project Mohona Standup - 2026/11/01 11:00 GMT+06:00 - Notes by Gemini", "2026-11-01T06:00:00Z", "raw")
        self.db.upsert_transcript("doc-09-fb", "Project Mohona Standup - 2026/12/09 11:00 GMT+06:00 - Notes by Gemini", "2026-12-09T06:00:00Z", "raw")
        self.db.upsert_transcript("doc-oneoff", "Ad-hoc Design Chat - 2026/12/12", "2026-12-12T11:00:00Z", "raw")
        self.db.upsert_transcript("doc-ambig", "Weekly Sync - 2026/12/10", "2026-12-10T16:00:00Z", "raw")

        stats1 = meeting_links.link_transcripts_to_series(self.db)
        self.assertEqual(stats1["linked"], 3)
        self.assertEqual(stats1["cleared"], 0)
        self.assertEqual(self.db.get_transcript_by_id("doc-04")["calendar_series_id"], "primary|mohseries")
        self.assertEqual(self.db.get_transcript_by_id("doc-04")["status"], "bundled")
        self.assertEqual(self.db.get_transcript_by_id("doc-11")["calendar_series_id"], "primary|mohseries")
        self.assertEqual(self.db.get_transcript_by_id("doc-09-fb")["calendar_series_id"], "primary|mohseries")
        self.assertEqual(self.db.get_transcript_by_id("doc-wrong-date")["calendar_series_id"], "")
        self.assertEqual(self.db.get_transcript_by_id("doc-oneoff")["calendar_series_id"], "")
        self.assertEqual(self.db.get_transcript_by_id("doc-ambig")["calendar_series_id"], "")

        # Idempotent re-run produces zero updates.
        stats2 = meeting_links.link_transcripts_to_series(self.db)
        self.assertEqual((stats2["linked"], stats2["cleared"]), (0, 0))

        # Shared running doc demotion: doc-11 now also appears on a 2nd occurrence -> must clear calendar_series_id to ''!
        self._add_cal(
            "calendar:primary:e4", thread_id="mohseries_R20261207T110000", start="2026-12-18T11:00:00+06:00",
            ts="2026-12-18T05:00:00Z", attached_doc_ids=["doc-11"],
        )
        # Multi-series doc demotion: doc-04 now also appears on a second series -> must clear calendar_series_id to ''!
        self._add_cal(
            "calendar:primary:other", thread_id="otherseries", title="Other Meeting",
            start="2026-12-19T11:00:00+06:00", ts="2026-12-19T05:00:00Z", attached_doc_ids=["doc-04"],
        )
        stats3 = meeting_links.link_transcripts_to_series(self.db)
        self.assertEqual(stats3["cleared"], 2)
        self.assertEqual(self.db.get_transcript_by_id("doc-11")["calendar_series_id"], "")
        self.assertEqual(self.db.get_transcript_by_id("doc-04")["calendar_series_id"], "")
        self.assertEqual(self.db.get_transcript_by_id("doc-09-fb")["calendar_series_id"], "primary|mohseries")

    def test_epoch_prefixed_series_and_prepare_no_sync_runs_linking(self):
        epoch = "abcdef0123456789abcdef0123456789"
        cal_hash = hashlib.sha256(b"primary").hexdigest()
        prefix = f"calendar@{epoch}:{cal_hash}:"
        self.db.set_sync_value("calendar_epoch", epoch)
        self._add_cal(
            f"{prefix}ev1",
            thread_id=f"{prefix}series:mohseries_R20261207T110000Z",
            container="primary",
            start="2026-12-11T11:00:00Z",
            ts="2026-12-11T11:00:00Z",
            attached_doc_ids=["doc-ep"],
        )
        self.db.upsert_transcript("doc-ep", "Project Mohona Standup - 2026/12/11", "2026-12-11T12:00:00Z", "raw")
        cfg = {
            "storage": {"transcripts_dir": str(self.root / "raw_tr")},
            "user": {"name": "Sam", "email": "sam@example.com"},
        }
        app.prepare(argparse.Namespace(no_sync=True), cfg, self.db)
        self.assertEqual(
            self.db.get_transcript_by_id("doc-ep")["calendar_series_id"],
            f"{prefix}series:mohseries",
        )


class ExtractionProvenanceTest(Base):
    def test_prompts_and_output_budget_invariants(self):
        self.assertEqual(groups.OUTPUT_TOKENS_PER_ITEM, 30)
        new_task_schema = prompts.BRIEFING_SCHEMA["properties"]["new_tasks"]["items"]
        wait_schema = prompts.BRIEFING_SCHEMA["properties"]["waiting_on_others"]["items"]
        self.assertIn("why", new_task_schema["properties"])
        self.assertNotIn("why", new_task_schema["required"])
        self.assertIn("why", wait_schema["properties"])
        self.assertNotIn("why", wait_schema["required"])

    def test_multi_statement_transcript_unquoted_date_salvage_and_notes_evidence(self):
        self.db.upsert_transcript(
            "doc-moh-11",
            "Project Mohona Standup - 2026/12/11 11:00 GMT+06:00 - Notes by Gemini",
            "2026-12-11T06:00:00Z",
            "raw",
        )
        # Unquoted meeting_date produces PyYAML datetime.date!
        extracted = (
            "file_id: doc-moh-11\n"
            "meeting_title: Project Mohona Standup - 2026/12/11 11:00 GMT+06:00 - Notes by Gemini\n"
            "meeting_date: 2026-12-11\n"
            "summary: Reviewed WIF deployment and Mohona 104 rollout.\n"
            "my_action_items:\n"
            "  - task: Verify WIF deployment on UAT\n"
            "    requester: Ishmamur Rahman\n"
            "    due: null\n"
            '    quote: "Ishmamur: Sam, can you verify the WIF deployment on UAT?"\n'
            "  - task: Share load test numbers\n"
            "    requester: Adib\n"
            "    due: null\n"
            '    quote: "Adib: Please share the load test numbers too."\n'
            "waiting_on_others:\n"
            "  - owner: Adib\n"
            "    item: Adib will push Mohona 104 fix for Sam Doe\n"
            "    due: null\n"
            "decisions:\n"
            "  - Freeze schema changes until Friday.\n"
            "open_questions: []\n"
        )
        self.db.save_transcript_extraction("doc-moh-11", extracted)
        with self.db.connect() as conn:
            conn.execute("UPDATE transcripts SET calendar_series_id = 'primary|mohseries' WHERE file_id = 'doc-moh-11'")

        batch_id, _ = self.batch()
        long_why = "   Asked during Mohona standup\n to verify WIF on UAT. " + ("x" * 200)
        reply = self.reply(
            batch_id,
            new_tasks=[
                self.ask(title="Verify WIF on UAT", asked_by="Ishmamur Rahman", why=long_why, evidence=["m2", "m999"]),
                self.ask(title="Share load test numbers", asked_by="Adib", why="Requested in standup", evidence=["m3"]),
            ],
            waiting_on_others=[
                {"who": "Adib", "what": "Push Mohona 104 fix", "due": None, "why": "Unblocks Sam's UAT verification", "evidence": ["m4"]},
            ],
            fyi=[
                {"type": "announcement", "title": "Schema freeze until Friday", "url": "", "evidence": ["m5"]},
            ],
            ignored={"handled": ["m1"]},
        )
        # Strict mode rejects unknown alias m999; salvage mode applies cleanly without KeyError!
        with self.assertRaises(extract.PatchError):
            extract.apply(self.db, self.config, reply)
        report = extract.apply(self.db, self.config, reply, salvage=True)
        self.assertEqual(len(report.added), 2)
        self.assertEqual(report.notes, 2)

        tasks = {t["title"]: t for t in self.db.get_tasks()}
        ev1 = tasks["Verify WIF on UAT"]["evidence"]
        self.assertEqual(len(ev1), 1)
        self.assertEqual(ev1[0]["source"], "transcript:doc-moh-11")
        self.assertEqual(ev1[0]["type"], "meeting")
        self.assertEqual(ev1[0]["where"], "Project Mohona Standup")
        self.assertEqual(ev1[0]["when"], "2026-12-11")
        self.assertEqual(ev1[0]["who"], "Ishmamur Rahman")
        self.assertEqual(ev1[0]["quote"], "Ishmamur: Sam, can you verify the WIF deployment on UAT?")
        self.assertEqual(len(ev1[0]["why"]), 160)
        self.assertNotIn("\n", ev1[0]["why"])
        self.assertEqual(ev1[0]["calendar_series_id"], "primary|mohseries")
        self.assertEqual(ev1[0]["ordinal"], 1)
        self.assertEqual(ev1[0]["link"], "https://docs.google.com/document/d/doc-moh-11")

        ev2 = tasks["Share load test numbers"]["evidence"]
        self.assertEqual(ev2[0]["who"], "Adib")
        self.assertEqual(ev2[0]["ordinal"], 2)
        self.assertEqual(ev2[0]["why"], "Requested in standup")

        with self.db.connect() as conn:
            notes = {r["type"]: json.loads(r["evidence_json"]) for r in conn.execute("SELECT type, evidence_json FROM notes")}
        self.assertEqual(notes["waiting"][0]["quote"], "Adib will push Mohona 104 fix for Sam Doe")
        self.assertEqual(notes["waiting"][0]["who"], "Adib")
        self.assertEqual(notes["waiting"][0]["why"], "Unblocks Sam's UAT verification")
        self.assertEqual(notes["waiting"][0]["ordinal"], 3)
        self.assertEqual(notes["waiting"][0]["calendar_series_id"], "primary|mohseries")
        self.assertEqual(notes["announcement"][0]["quote"], "Freeze schema changes until Friday.")
        self.assertEqual(notes["announcement"][0]["ordinal"], 4)

    def test_legacy_string_yaml_by_refs_twin_merge_chat_gmail_and_touch(self):
        # Legacy string entries in transcript YAML must not crash.
        self.db.upsert_transcript("doc-legacy", "Sync - 2026/12/10", "2026-12-10T10:00:00Z", "raw")
        self.db.save_transcript_extraction(
            "doc-legacy",
            "summary: Quick sync\nmy_action_items:\n  - 'Bob: Review Org/api#7 urgently'\nwaiting_on_others:\n  - 'Client will send Sam the deck'\n",
        )
        # Chat + Gmail mentioning the same PR review Org/api#7 -> triggers by_refs twin-merging.
        self.db.set_sync_value("chat_users", json.dumps({"users/42": "Bob Smith"}))
        self.chat(1, "Hey <users/42> please check Org/api#7", sender="users/42", container="Alpha (SPACE)")
        self.db.upsert_raw_item(
            source_key="gmail:msg-9",
            source_type="gmail",
            thread_id="gth-9",
            container="INBOX",
            item_timestamp=iso(minutes=-20),
            modified_token="1",
            payload={"from": "Carol <carol@example.com>", "subject": "PR Org/api#7 review", "body": "Please review Org/api#7 today."},
            mark_unprocessed=True,
        )

        batch_id, _ = self.batch()
        aliases = extract.get_batch(self.db, batch_id)
        by_src = {v: k for k, v in aliases.items() if not v.startswith("transcript:")}
        c_alias = by_src["chat:spaces/S/messages/1"]
        e_alias = by_src["gmail:msg-9"]
        m_aliases = sorted(k for k, v in aliases.items() if v == "transcript:doc-legacy")
        # m_aliases[0] = summary, [1] = my_action_items[0], [2] = waiting_on_others[0]

        reply = self.reply(
            batch_id,
            new_tasks=[
                self.ask(kind="review", title="Review Org/api#7", refs=["Org/api#7"], why="", evidence=[c_alias]),
                self.ask(kind="review", title="Review Org/api#7 email", refs=["Org/api#7"], why="Requested by Carol over email", evidence=[e_alias]),
                self.ask(kind="task", title="Follow up on legacy item", asked_by="Bob", evidence=[m_aliases[1]]),
            ],
            waiting_on_others=[
                {"who": "Client", "what": "Send deck", "evidence": [m_aliases[2]]},
            ],
            ignored={"handled": [m_aliases[0]]},
        )
        extract.apply(self.db, self.config, reply)

        tasks = {t["title"]: t for t in self.db.get_tasks()}
        # Twin-merged PR review task carries both chat and gmail evidence AND preserved `why`.
        pr_task = tasks["Review Org/api#7"]
        self.assertEqual([e["type"] for e in pr_task["evidence"]], ["chat", "gmail"])
        self.assertEqual(pr_task["evidence"][0]["who"], "Bob Smith")
        self.assertIn("@Bob Smith", pr_task["evidence"][0]["quote"])
        self.assertEqual(pr_task["evidence"][0]["why"], "Requested by Carol over email")
        self.assertEqual(pr_task["evidence"][1]["where"], "PR Org/api#7 review")
        self.assertEqual(pr_task["evidence"][1]["who"], "Carol <carol@example.com>")

        # Legacy string action item populated cleanly.
        leg_task = tasks["Follow up on legacy item"]
        self.assertEqual(leg_task["evidence"][0]["who"], "Bob")
        self.assertEqual(leg_task["evidence"][0]["quote"], "Bob: Review Org/api#7 urgently")

        # Now update pr_task via touch() with a follow-up chat message -> earlier evidence preserved!
        self.chat(2, "Reminder on Org/api#7", sender="users/42", container="Alpha (SPACE)")
        batch2, _ = self.batch()
        extract.apply(
            self.db,
            self.config,
            self.reply(batch2, updates=[{"id": pr_task["id"], "waiting": "Bob Smith", "evidence": ["c1"]}]),
        )
        refreshed = next(t for t in self.db.get_tasks() if t["id"] == pr_task["id"])
        self.assertEqual(len(refreshed["evidence"]), 3)
        self.assertEqual(refreshed["evidence"][-1]["quote"], "Reminder on Org/api#7")

    def test_merge_evidence_dedup_transcript_ordinal_and_quote_hash_fallback(self):
        a = {"source": "transcript:f1", "type": "meeting", "quote": "Same quote", "ordinal": 1}
        b = {"source": "transcript:f1", "type": "meeting", "quote": "Same quote", "ordinal": 2}
        a_dup = {"source": "transcript:f1", "type": "meeting", "quote": "Same quote", "ordinal": 1, "why": "Filled"}
        merged = extract.merge_evidence([a], [b, a_dup])
        self.assertEqual(len(merged), 2)
        self.assertEqual(merged[0]["why"], "Filled")

        no_ord_1 = {"source": "transcript:f1", "type": "meeting", "quote": "Quote A"}
        no_ord_2 = {"source": "transcript:f1", "type": "meeting", "quote": "Quote B"}
        no_ord_1_dup = {"source": "transcript:f1", "type": "meeting", "quote": "Quote A"}
        self.assertEqual(len(extract.merge_evidence([no_ord_1], [no_ord_2, no_ord_1_dup])), 2)


class ReviewProvenanceTest(Base):
    def test_meeting_task_review_populates_asked_in_wanted_own_and_separate_delivery(self):
        self.db.upsert_transcript(
            "doc-r1",
            "Architecture Sync - 2026/12/01 10:00 GMT+00:00",
            "2026-12-03T10:00:00Z",  # Modified 2 days later -> title date must stay start cutoff!
            "raw",
        )
        self.db.save_transcript_extraction(
            "doc-r1",
            "file_id: doc-r1\nmeeting_date: 2026-12-01\nsummary: Discussed Org/api#7.\n"
            "my_action_items:\n"
            "  - task: Handle rollout\n"
            "    requester: Ishmamur\n"
            "    due: null\n"
            '    quote: "Ishmamur: After Org/api#7 lands, send a follow-up summary email on kubernetes canary"\n'
            "waiting_on_others: []\ndecisions: []\nopen_questions: []\n",
        )
        self.pr(7, live_state="MERGED")
        # Follow-up chat sent on 2026-12-02 (after title date 2026-12-01, BEFORE doc modified_time 2026-12-03!)
        # Shares words with the meeting quote ("kubernetes", "canary") but NOT with the short task title ("Handle rollout").
        self.chat(
            1,
            "Sent the kubernetes canary update to everyone",
            when="2026-12-02T09:00:00Z",
            sender="Sam Doe",
            processed=True,
        )

        batch_id, _ = self.batch()
        extract.apply(
            self.db,
            self.config,
            self.reply(
                batch_id,
                new_tasks=[self.ask(title="Handle rollout", asked_by="Ishmamur", why="From arch sync", evidence=["m2"])],
                ignored={"handled": ["m1"]},
            ),
        )

        built = review.build(self.db, self.config, groups.estimate_tokens, 60000)
        self.assertEqual(len(built), 1)
        prompt_text, batch = built[0]
        payload = json.loads(prompt_text.split("\nDATA\n", 1)[1])
        item = payload["items"][0]

        # 1. asked_in populated from stored meeting evidence
        self.assertEqual(len(item["asked_in"]), 1)
        self.assertEqual(item["asked_in"][0]["from"], "Ishmamur")
        self.assertEqual(item["asked_in"][0]["time"], "2026-12-01")
        self.assertIn("kubernetes canary", item["asked_in"][0]["text"])
        self.assertEqual(item["asked_in"][0]["why"], "From arch sync")
        # 2. Meeting quote words matched later chat (and title-date 2026-12-01 cutoff was preserved!)
        self.assertEqual(len(item["later"]), 1)
        self.assertIn("kubernetes canary", item["later"][0]["text"])
        # 3. PR ref extracted from meeting quote appears in live_states,
        #    AND _separate_delivery() saw "send a follow-up summary email" so MERGED alone is NOT allowed as proof!
        self.assertTrue(any(s["ref"] == "org/api#7" for s in item.get("live_states", [])))
        self.assertEqual(batch["items"][item["id"]]["refs"], {})

    def test_legacy_meeting_fallback_chat_view_preservation_and_waiting_anchor(self):
        # Legacy meeting task (empty evidence_json) with compact-JSON extracted_yaml
        self.db.upsert_transcript("doc-leg", "Mohona Sync - 2026/12/01", "2026-12-01T10:00:00Z", "raw")
        compact_json = json.dumps({
            "file_id": "doc-leg",
            "meeting_title": "Mohona Sync",
            "meeting_date": "2026-12-01",
            "summary": "Reviewed deployment checklist and timeline.",
            "my_action_items": [
                {"task": "Verify WIF deployment", "requester": "Ishmamur", "due": None, "quote": "Ishmamur: Please verify WIF deployment by Friday"},
                {"task": "Update docs", "requester": "Adib", "due": None, "quote": "Adib: Update onboarding docs"},
            ],
            "waiting_on_others": [
                {"owner": "Adib", "item": "Send staging credentials to Sam", "due": None},
            ],
            "decisions": [],
            "open_questions": [],
        })
        self.db.save_transcript_extraction("doc-leg", compact_json)
        with self.db.connect() as conn:
            conn.execute(
                "INSERT INTO tasks(id, title, requester, sources_json, evidence_json, first_seen, last_activity, created_at, updated_at) "
                "VALUES ('T-010', 'Verify WIF deployment', 'Ishmamur', '[\"transcript:doc-leg\"]', '[]', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', 'now', 'now')"
            )
            conn.execute(
                "INSERT INTO tasks(id, title, requester, sources_json, evidence_json, first_seen, last_activity, created_at, updated_at) "
                "VALUES ('T-011', 'Completely renamed unrelated title', '', '[\"transcript:doc-leg\"]', '[]', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', 'now', 'now')"
            )
            conn.execute(
                "INSERT INTO notes(id, type, title, who, sources_json, evidence_json, first_seen) "
                "VALUES ('W-001', 'waiting', 'Send staging credentials', 'Adib', '[\"transcript:doc-leg\"]', '[]', '2026-12-01T10:00:00Z')"
            )
        # Chat task with edited_at must preserve view(r) fields (edited, "me").
        chat_key = "chat:spaces/S/messages/55"
        self.db.upsert_raw_item(
            source_key=chat_key,
            source_type="chat",
            thread_id="spaces/S/threads/t55",
            container="Team (SPACE)",
            item_timestamp="2026-12-01T08:00:00Z",
            modified_token="1",
            payload={"text": "I will send the budget", "sender": "Sam Doe", "edited_at": "2026-12-01T08:15:00Z", "channel_role": "work"},
            mark_unprocessed=False,
        )
        with self.db.connect() as conn:
            conn.execute(
                "INSERT INTO tasks(id, title, sources_json, evidence_json, first_seen, last_activity, created_at, updated_at) "
                "VALUES ('T-012', 'Send budget', ?, '[]', '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z', 'now', 'now')",
                (json.dumps([chat_key]),),
            )

        prompt_text, batch = review.build(self.db, self.config, groups.estimate_tokens, 60000)[0]
        by_id = {it["id"]: it for it in json.loads(prompt_text.split("\nDATA\n", 1)[1])["items"]}

        # Matched legacy action item quote
        self.assertIn("verify WIF deployment", by_id["T-010"]["asked_in"][0]["text"])
        self.assertEqual(by_id["T-010"]["asked_in"][0]["from"], "Ishmamur")
        # Renamed title with no match falls back safely to summary (never shows Adib's unrelated action item)
        self.assertEqual(by_id["T-011"]["asked_in"][0]["text"], "Reviewed deployment checklist and timeline.")
        # Waiting note matched waiting_on_others
        self.assertIn("staging credentials", by_id["W-001"]["asked_in"][0]["text"])
        # Chat task preserves view(r) with edited and "me"
        self.assertEqual(by_id["T-012"]["asked_in"][0]["from"], "me")
        self.assertIn("edited", by_id["T-012"]["asked_in"][0])

        # Changing waiting note's evidence_json changes its anchor -> stale review verdict is rejected!
        with self.db.connect() as conn:
            conn.execute(
                "UPDATE notes SET evidence_json = '[{\"source\":\"transcript:doc-leg\",\"quote\":\"New quote\"}]' WHERE id = 'W-001'"
            )
        reply = json.dumps({
            "verdicts": [
                {"id": "W-001", "verdict": "not_mine", "proof": "", "duplicate_of": "", "due_applies": True, "impact": "none", "still_waiting": False, "why": "stale"}
            ]
        })
        changes = review.apply(self.db, self.config, reply, batch)
        self.assertEqual(changes, [])

    def test_duplicate_task_merge_merges_evidence_and_pops_ready_even_with_same_sources(self):
        self.db.upsert_transcript("doc-d", "Standup - 2026/12/01", "2026-12-01T10:00:00Z", "raw")
        self.db.save_transcript_extraction("doc-d", "summary: Standup\n")
        ev1 = [{"source": "transcript:doc-d", "type": "meeting", "quote": "Quote 1", "ordinal": 1}]
        ev2 = [{"source": "transcript:doc-d", "type": "meeting", "quote": "Quote 2", "ordinal": 2}]
        with self.db.connect() as conn:
            for tid, title, ev in (("T-001", "Verify WIF", ev1), ("T-002", "Check WIF deployment", ev2)):
                conn.execute(
                    "INSERT INTO tasks(id, title, sources_json, evidence_json, first_seen, last_activity, created_at, updated_at) "
                    "VALUES (?, ?, '[\"transcript:doc-d\"]', ?, '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', 'now', 'now')",
                    (tid, title, json.dumps(ev)),
                )

        _, batch = review.build(self.db, self.config, groups.estimate_tokens, 60000)[0]
        # Verdict 1 marks T-002 duplicate of T-001 (same sources_json, DIFFERENT evidence_json).
        # Verdict 2 tries to mark T-001 maybe_done in the same batch -> MUST be skipped because T-001 was popped from ready!
        reply = json.dumps({
            "verdicts": [
                {"id": "T-002", "verdict": "duplicate", "proof": "", "duplicate_of": "T-001", "due_applies": True, "impact": "none", "still_waiting": False, "why": "same"},
                {"id": "T-001", "verdict": "maybe_done", "proof": "", "duplicate_of": "", "due_applies": True, "impact": "none", "still_waiting": False, "why": "should be skipped"},
            ]
        })
        review.apply(self.db, self.config, reply, batch)

        tasks = {t["id"]: t for t in self.db.get_tasks()}
        self.assertEqual(tasks["T-002"]["status"], "cancelled")
        self.assertEqual(len(tasks["T-001"]["evidence"]), 2)
        self.assertEqual([e["ordinal"] for e in tasks["T-001"]["evidence"]], [1, 2])
        self.assertNotIn("doubt", tasks["T-001"]["facts"])


class CalendarStructuredMetadataTest(unittest.TestCase):
    def test_structured_attendee_fields_resource_filtering_and_omitted_guard(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        db = WorkspaceDB(root / "c.db", root / "backups")
        service = mock.Mock()
        execute = service.events.return_value.list.return_value.execute

        event = {
            "id": "e1",
            "summary": "Mohona Standup",
            "recurringEventId": "mohseries",
            "start": {"dateTime": "2026-12-11T05:00:00Z"},
            "end": {"dateTime": "2026-12-11T05:30:00Z"},
            "organizer": {"displayName": "Lead", "email": "Lead@Example.COM"},
            "attendees": [
                {"email": "ME@Example.COM", "displayName": "Me", "responseStatus": "accepted"},
                {"email": "Ishmamur@Example.COM", "responseStatus": "tentative"},
                {"email": "room-a@resource.calendar.google.com", "displayName": "Conf Room A", "resource": True, "responseStatus": "accepted"},
            ],
        }
        execute.return_value = {"items": [event]}
        stats, _ = sync_calendar(service, db, {"user": {"email": "me@example.com"}})
        self.assertEqual(stats["inserted"], 1)
        p = db.get_raw_items("calendar")[0]["payload"]
        self.assertEqual(p["organizer_email"], "lead@example.com")
        self.assertEqual(p["attendee_count"], 2)
        self.assertEqual(
            p["attendee_records"],
            [
                {"name": "Me", "email": "me@example.com", "status": "accepted", "self": True},
                {"name": "Ishmamur@Example.COM", "email": "ishmamur@example.com", "status": "tentative"},
            ],
        )

        # Under attendeesOmitted=True without organizer or full guest list -> zero writes!
        del event["organizer"]
        event["attendeesOmitted"] = True
        event["attendees"] = []
        stats2, _ = sync_calendar(service, db, {"user": {"email": "me@example.com"}})
        self.assertEqual(stats2["unchanged"], 1)
        self.assertEqual(db.get_raw_items("calendar")[0]["payload"], p)

        # Brand-new event with attendeesOmitted=True and no prev must omit attendee_count (partial roster is not exact).
        omitted_event = {
            "id": "e-big",
            "summary": "Company All-Hands",
            "start": {"dateTime": "2026-12-12T05:00:00Z"},
            "end": {"dateTime": "2026-12-12T06:00:00Z"},
            "attendeesOmitted": True,
            "attendees": [{"email": "me@example.com", "self": True, "responseStatus": "accepted"}],
        }
        execute.return_value = {"items": [omitted_event]}
        stats3, _ = sync_calendar(service, db, {"user": {"email": "me@example.com"}})
        self.assertEqual(stats3["inserted"], 1)
        big_p = db.get_raw_item_payload("calendar:primary:e-big")
        self.assertNotIn("attendee_count", big_p)
        self.assertEqual(big_p["attendees"], ["me@example.com (accepted)"])


class RefreshLinkingIntegrationTest(unittest.TestCase):
    def test_refresh_sources_only_runs_link_transcripts_to_series_before_checkpoint(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        remote = workspace(root)
        self.addCleanup(remote.conn.close)
        run_id = "run-link-test"
        remote.execute(
            "INSERT INTO runs(id, trigger, state, created_at, ai_mode) VALUES (?, 'web', 'queued', 'now', 'sources_only')",
            (run_id,),
        )
        remote.execute(
            "INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, 'now')",
            (json.dumps({name: {"enabled": False} for name in ("gmail", "calendar", "drive_transcripts", "chat", "jira", "github")}),),
        )

        def fake_sync(wdb, _config, **_kwargs):
            wdb.upsert_raw_item(
                source_key="calendar:primary:e1",
                source_type="calendar",
                thread_id="mohseries_R20261207T110000",
                container="primary",
                item_timestamp="2026-12-11T05:00:00Z",
                modified_token="1",
                payload={"title": "Mohona Standup", "start": "2026-12-11T11:00:00+06:00", "status": "confirmed", "my_rsvp": "accepted", "attached_doc_ids": ["doc-11"]},
                mark_unprocessed=False,
            )
            wdb.upsert_transcript("doc-11", "Mohona Standup - 2026/12/11", "2026-12-11T06:00:00Z", "raw")
            return set()

        run_id, gen = refresh.claim(remote, run_id, False, sources_only=True)
        job = refresh.Job(remote, run_id, gen, refresh.Log(False, io.StringIO()), root)
        with mock.patch("app.run_all_syncs", side_effect=fake_sync), mock.patch("jobs.discover.discover", return_value={}):
            state = job.run()
        self.assertEqual(state, "succeeded")
        row = remote.execute("SELECT calendar_series_id FROM transcripts WHERE file_id = 'doc-11'")[0]
        self.assertEqual(row["calendar_series_id"], "primary|mohseries")


if __name__ == "__main__":
    unittest.main()
