"""Hosted job: settings parity, snapshot write-back, claims, guards and quiet logs.

A local SQLite file stands in for Turso, behind the same interface as jobs.hrana.Hrana.
"""
from __future__ import annotations

import copy
import io
import json
import sqlite3
import tempfile
import threading
import unittest
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from contextlib import closing, redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any
from unittest import mock

import yaml

from jobs import migrate, refresh, snapshot
from jobs.hrana import FAIL_UNLESS, DatabaseError, GuardFailed
from jobs.settings import DEFAULTS, SettingsError, build_config, import_config, validate

ROOT = Path(__file__).resolve().parent.parent
OPEN: list[sqlite3.Connection] = []
SENTINEL = "SENTINEL-7d1c-secret-title"


class FakeHrana:
    """jobs.hrana.Hrana on a local SQLite file."""

    def __init__(self, path: Path):
        self.endpoint = path.resolve().as_uri()  # Stable synthetic workspace identity, like Hrana.endpoint.
        self.conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.lock = threading.Lock()

    def _run(self, sql: str, args: Any = ()) -> list[dict[str, Any]]:
        cur = self.conn.execute(sql, tuple(args))
        return [dict(r) for r in cur.fetchall()] if cur.description else []

    def execute(self, sql: str, args: Any = ()) -> list[dict[str, Any]]:
        with self.lock:
            try:
                return self._run(sql, args)
            except sqlite3.Error as exc:
                raise DatabaseError(str(exc)) from exc

    def many(self, stmts: Any) -> list[list[dict[str, Any]]]:
        return [self.execute(s, a) for s, a in stmts]

    def transaction(self, stmts: Any, guard: str | None = None, guard_args: Any = ()) -> list[list[dict[str, Any]]]:
        with self.lock:
            self.conn.execute("BEGIN IMMEDIATE")
            try:
                if guard:
                    try:
                        self._run(FAIL_UNLESS.format(cond=guard), guard_args)
                    except sqlite3.Error as exc:
                        raise GuardFailed("guard") from exc
                try:
                    out = [self._run(s, a) for s, a in stmts]
                except sqlite3.Error as exc:
                    raise DatabaseError(str(exc)) from exc
            except Exception:
                self.conn.execute("ROLLBACK")
                raise
            self.conn.execute("COMMIT")
            return out


def workspace(tmp: Path) -> FakeHrana:
    db = FakeHrana(tmp / "remote.db")
    OPEN.append(db.conn)
    migrate.apply(db, "workspace")
    return db


def add_task(db: Any, task_id: str, title: str, **extra: Any) -> None:
    row = {
        "id": task_id, "title": title, "created_at": "2026-12-01T00:00:00+00:00",
        "updated_at": "2026-12-01T00:00:00+00:00", **extra,
    }
    cols = list(row)
    db.execute(f"INSERT INTO tasks ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})", [row[c] for c in cols])


class Settings(unittest.TestCase):
    def test_example_config_builds_the_same_config(self):
        raw = yaml.safe_load((ROOT / "config.example.yaml").read_text(encoding="utf-8"))
        built = build_config(import_config(raw), "/tmp/w")
        for section in ("user", "ranking", "gmail", "calendar", "chat", "drive_transcripts"):
            self.assertEqual(built[section], raw[section], section)
        self.assertEqual(
            [{"name": p["name"], "shorthand": p["shorthand"]} for p in built["projects"]],
            raw["projects"],
            "projects",
        )
        self.assertEqual(built["llm"]["profile"], raw["llm"]["profile"])
        for name, spec in raw["llm"]["models"].items():
            self.assertEqual(built["llm"]["models"][name], spec)
        for section in ("github", "jira"):
            expect = {**raw[section]}
            got = {k: v for k, v in built[section].items() if k != "targets"}
            if section == "github":
                expect["repos"] = [r if isinstance(r, dict) else {"repo": r, "project": ""} for r in expect["repos"]]
            self.assertEqual(got, expect, section)

    def test_defaults_are_valid(self):
        self.assertEqual(validate({}), DEFAULTS)

    def test_invalid_values_are_rejected(self):
        bad = [
            {"user": {"timezone": "Mars/Base"}},
            {"user": {"nickname": "x"}},
            {"ranking": {"now_max": 0}},
            {"github": {"repos": [{"repo": "not a repo", "project": ""}]}},
            {"llm": {"profile": "missing"}},
            {"gmail": {"enabled": "yes"}},
        ]
        models = copy.deepcopy(DEFAULTS["llm"]["models"])
        models["flash-lite"]["chunk"]["input_tokens"] = 900000
        bad.append({"llm": {"models": models}})
        for case in bad:
            with self.subTest(case=case), self.assertRaises(SettingsError):
                validate(case)

    def test_scopes_follow_enabled_google_sources(self):
        s = validate({"gmail": {**DEFAULTS["gmail"], "enabled": False}})
        scopes = build_config(s, "/tmp/w")["auth"]["scopes"]
        self.assertNotIn("https://www.googleapis.com/auth/gmail.readonly", scopes)
        self.assertIn("https://www.googleapis.com/auth/calendar.readonly", scopes)

    def test_timezone_validation_matches_worker(self):
        for ok in ("Asia/Dhaka", "UTC", "GMT", "US/Eastern", "Etc/GMT-6"):
            self.assertEqual(validate({"user": {"timezone": ok}})["user"]["timezone"], ok)
        for bad in ("+05:30", "PST", "asia/dhaka", "Mars/Base"):
            with self.subTest(tz=bad), self.assertRaises(SettingsError):
                validate({"user": {"timezone": bad}})

    def test_drop_unknown_keeps_custom_values_while_strict_rejects(self):
        stored = {
            "obsolete": True,
            "user": {"timezone": "Asia/Dhaka", "old_key": 1},
            "projects": [{"name": "Core", "shorthand": "CORE", "extra": "x"}],
        }
        with self.assertRaises(SettingsError):
            validate(stored)
        cleaned = validate(stored, drop_unknown=True)
        self.assertEqual(cleaned["user"]["timezone"], "Asia/Dhaka")
        self.assertEqual(
            cleaned["projects"],
            [{
                "name": "Core",
                "shorthand": "CORE",
                "keywords": [],
                "chat_spaces": [],
                "github_repos": [],
                "jira_site": "",
                "jira_email": "",
                "jira_project_keys": [],
                "jira_handed_off_statuses": [],
            }],
        )
        self.assertEqual(validate(cleaned)["user"]["timezone"], "Asia/Dhaka")


class Snapshot(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.remote = workspace(self.tmp)
        add_task(self.remote, "T-001", "Review the plan")
        add_task(self.remote, "T-002", "Send the report")
        self.remote.execute("UPDATE sync_state SET value = '3' WHERE key = 'next_task_seq'")
        self.local, self.base = self.tmp / "local.db", self.tmp / "base.db"
        snapshot.download(self.remote, self.local)
        snapshot.copy(self.local, self.base)

    def local_exec(self, sql: str, args: Any = ()) -> None:
        with closing(sqlite3.connect(self.local)) as conn:
            conn.execute(sql, args)
            conn.commit()

    def remote_task(self, task_id: str) -> dict[str, Any]:
        return self.remote.execute("SELECT * FROM tasks WHERE id = ?", (task_id,))[0]

    def test_download_keeps_hosted_columns(self):
        with closing(sqlite3.connect(self.local)) as conn:
            cols = {r[1] for r in conn.execute("PRAGMA table_info(tasks)")}
        self.assertTrue({"planned_date", "revision", "kind"} <= cols)

    def test_download_leaves_the_search_triggers_remote(self):
        with closing(sqlite3.connect(self.local)) as conn:
            objects = {r[0] for r in conn.execute("SELECT name FROM sqlite_master")}
        self.assertFalse({n for n in objects if n.startswith("task_search")})
        self.local_exec("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('T-009', 'Local', 'x', 'x')")

    def test_task_added_during_download_does_not_collide_locally(self):
        from core.db import WorkspaceDB

        real_exec = self.remote.execute
        added = False

        def insert_after_sync_state(sql: str, args: Any = ()) -> Any:
            nonlocal added
            rows = real_exec(sql, args)
            if not added and 'FROM "sync_state"' in sql:
                added = True
                add_task(self.remote, "T-003", "Added mid-download")
                real_exec("UPDATE sync_state SET value = '4' WHERE key = 'next_task_seq'")
            return rows

        fresh = self.tmp / "mid-download.db"
        with mock.patch.object(self.remote, "execute", insert_after_sync_state):
            snapshot.download(self.remote, fresh)
        wdb = WorkspaceDB(fresh, self.tmp / "backups")
        with wdb.connect() as conn:
            self.assertEqual(wdb.allocate_task_id(conn), "T-004")

    def search_ids(self, words: str) -> set[str]:
        rows = self.remote.execute(
            "SELECT t.id FROM task_search s JOIN tasks t ON t.rowid = s.rowid WHERE task_search MATCH ?", (words,)
        )
        return {r["id"] for r in rows}

    def test_search_index_follows_the_write_back(self):
        self.assertEqual(self.search_ids('"plan"'), {"T-001"})
        self.local_exec("UPDATE tasks SET title = 'Review the budget' WHERE id = 'T-001'")
        self.local_exec(
            "INSERT INTO tasks (id, title, notes, created_at, updated_at) "
            "VALUES ('T-003', 'Call the vendor', 'about the budget', 'x', 'x')"
        )
        self.local_exec("UPDATE sync_state SET value = '4' WHERE key = 'next_task_seq'")
        self.local_exec("DELETE FROM tasks WHERE id = 'T-002'")
        snapshot.write_back(self.remote, self.base, self.local)
        self.assertEqual(self.search_ids('"plan"'), set())
        self.assertEqual(self.search_ids('"budget"'), {"T-001", "T-003"})
        self.assertEqual(self.search_ids('"report"'), set())
        check = self.remote.execute("INSERT INTO task_search(task_search, rank) VALUES ('integrity-check', 1)")
        self.assertEqual(check, [])

    def test_unchanged_copy_writes_nothing(self):
        self.assertEqual(snapshot.write_back(self.remote, self.base, self.local).changes, 0)

    def test_website_edit_during_run_survives(self):
        # The website plans T-001 for Friday while the run changes its deadline; revision bumps so web/MCP see the update.
        self.remote.execute("UPDATE tasks SET planned_date = '2026-12-11', revision = 5 WHERE id = 'T-001'")
        self.local_exec("UPDATE tasks SET due_date = '2026-12-14' WHERE id = 'T-001'")
        snapshot.write_back(self.remote, self.base, self.local)
        t = self.remote_task("T-001")
        self.assertEqual((t["planned_date"], t["due_date"], t["revision"]), ("2026-12-11", "2026-12-14", 6))

    def test_same_column_conflict_keeps_the_website_value(self):
        self.remote.execute("UPDATE tasks SET status = 'completed', closed_by = 'me' WHERE id = 'T-002'")
        self.local_exec("UPDATE tasks SET status = 'waiting' WHERE id = 'T-002'")
        result = snapshot.write_back(self.remote, self.base, self.local)
        self.assertEqual(self.remote_task("T-002")["status"], "completed")
        self.assertEqual(result.kept_remote, {"tasks": 1})
        with closing(sqlite3.connect(self.local)) as conn:
            self.assertEqual(conn.execute("SELECT status FROM tasks WHERE id = 'T-002'").fetchone()[0], "completed")

    def test_task_added_on_the_website_during_run_keeps_its_id(self):
        add_task(self.remote, "T-003", "Added on the website")
        self.remote.execute("UPDATE sync_state SET value = '4' WHERE key = 'next_task_seq'")
        self.local_exec(
            "INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('T-003', 'Found by the run', 'x', 'x')"
        )
        self.local_exec("UPDATE sync_state SET value = '4' WHERE key = 'next_task_seq'")
        result = snapshot.write_back(self.remote, self.base, self.local)
        self.assertEqual(result.renumbered, [("T-003", "T-004")])
        self.assertEqual(self.remote_task("T-003")["title"], "Added on the website")
        self.assertEqual(self.remote_task("T-004")["title"], "Found by the run")
        seq = self.remote.execute("SELECT value FROM sync_state WHERE key = 'next_task_seq'")[0]["value"]
        self.assertEqual(seq, "5")

    def test_sequence_never_moves_backwards(self):
        self.remote.execute("UPDATE sync_state SET value = '9' WHERE key = 'next_task_seq'")
        self.local_exec("UPDATE sync_state SET value = '4' WHERE key = 'next_task_seq'")
        snapshot.write_back(self.remote, self.base, self.local)
        self.assertEqual(self.remote.execute("SELECT value FROM sync_state WHERE key = 'next_task_seq'")[0]["value"], "9")

    def test_lost_claim_writes_nothing(self):
        self.remote.execute("INSERT INTO runs(id, trigger, state, created_at, claim_gen) VALUES ('r', 'web', 'running', 'x', 2)")
        self.local_exec("UPDATE tasks SET title = 'Changed' WHERE id = 'T-001'")
        with self.assertRaises(GuardFailed):
            snapshot.write_back(
                self.remote, self.base, self.local,
                guard="(SELECT claim_gen FROM runs WHERE id = ?) = ?", guard_args=["r", 1],
            )
        self.assertEqual(self.remote_task("T-001")["title"], "Review the plan")

    def test_delete_is_skipped_when_the_website_changed_the_row(self):
        self.remote.execute("UPDATE tasks SET notes = 'mine' WHERE id = 'T-001'")
        self.local_exec("DELETE FROM tasks WHERE id = 'T-001'")
        snapshot.write_back(self.remote, self.base, self.local)
        self.assertEqual(self.remote_task("T-001")["notes"], "mine")

    def test_meeting_briefs_round_trip_and_collision_renumbering(self):
        # Seed an existing brief remotely so download() copies it, then update + insert locally with colliding task IDs.
        initial_brief = {
            "version": 1,
            "project": "MOH",
            "prev_occurrence_at": "",
            "series_docs": [],
            "series_meeting_ids": [],
            "related_meeting_ids": [],
            "prep_bullets": [],
            "open_tasks": [{"id": "T-001", "edge": "series", "reason": "Existing"}],
            "waiting_on_others": [],
            "done_since_last": [],
            "notes": [],
        }
        self.remote.execute(
            "INSERT INTO meeting_briefs(brief_key, series_key, event_key, input_hash, mode, brief_json, generated_at, updated_at) "
            "VALUES ('primary|existing', 'primary|existing', 'calendar:primary:e0', 'h0', 'deterministic', ?, 't0', 't0')",
            (json.dumps(initial_brief),),
        )
        counts = snapshot.download(self.remote, self.local)
        self.assertEqual(counts["meeting_briefs"], 1)
        snapshot.copy(self.local, self.base)

        # Website adds a personal task taking T-003 while runner creates work tasks T-003 & T-004 and cites them in a brief.
        add_task(self.remote, "T-003", "Website personal task", scope="personal")
        self.remote.execute("UPDATE sync_state SET value = '4' WHERE key = 'next_task_seq'")

        self.local_exec(
            "INSERT INTO tasks (id, title, status, created_at, updated_at) VALUES ('T-003', 'Runner open ask', 'open', 'x', 'x')"
        )
        self.local_exec(
            "INSERT INTO tasks (id, title, status, created_at, updated_at) VALUES ('T-004', 'Runner completed', 'completed', 'x', 'x')"
        )
        self.local_exec("UPDATE sync_state SET value = '5' WHERE key = 'next_task_seq'")
        new_brief = {
            "version": 1,
            "project": "MOH",
            "prev_occurrence_at": "2026-12-11T05:00:00Z",
            "series_docs": [],
            "series_meeting_ids": [],
            "related_meeting_ids": [],
            "prep_bullets": [
                {"text": "Confirm open ask with team", "refs": ["T-003", "last_meeting"]},
                {"text": "Mention completed task", "refs": ["T-004"]},
            ],
            "open_tasks": [{"id": "T-003", "edge": "series", "reason": "From last standup"}],
            "waiting_on_others": [{"id": "W-001", "edge": "attendee", "reason": "Waiting on Adib"}],
            "done_since_last": [{"id": "T-004", "reason": "Completed since Dec 11"}],
            "notes": [],
        }
        self.local_exec(
            "INSERT INTO meeting_briefs(brief_key, series_key, event_key, input_hash, mode, brief_json, generated_at, updated_at) "
            "VALUES ('primary|new', 'primary|new', 'calendar:primary:e1', 'h1', 'ai', ?, 't1', 't1')",
            (json.dumps(new_brief),),
        )
        self.local_exec("DELETE FROM meeting_briefs WHERE brief_key = 'primary|existing'")

        result = snapshot.write_back(self.remote, self.base, self.local)
        self.assertEqual(result.renumbered, [("T-003", "T-005")])
        self.assertEqual(result.written.get("meeting_briefs"), 1)
        self.assertEqual(result.deleted.get("meeting_briefs"), 1)

        rows = {
            r["brief_key"]: json.loads(r["brief_json"])
            for r in self.remote.execute("SELECT brief_key, brief_json FROM meeting_briefs")
        }
        self.assertEqual(set(rows.keys()), {"primary|new"})
        remapped = rows["primary|new"]
        self.assertEqual([t["id"] for t in remapped["open_tasks"]], ["T-005"])
        self.assertEqual([d["id"] for d in remapped["done_since_last"]], ["T-004"])
        self.assertEqual(remapped["prep_bullets"][0]["refs"], ["T-005", "last_meeting"])
        self.assertEqual(remapped["prep_bullets"][1]["refs"], ["T-004"])
        # Website's personal task at T-003 stays untouched and is NOT referenced by the brief.
        self.assertEqual(self.remote_task("T-003")["scope"], "personal")
        self.assertEqual(self.remote_task("T-005")["title"], "Runner open ask")

    def edit_during_write(self, sql: str, args: Any = ()) -> Any:
        """Runs a website edit just after the job has read the remote rows, once."""
        real = snapshot._fetch_remote
        done: list[bool] = []

        def fetch(*a: Any, **k: Any) -> Any:
            rows = real(*a, **k)
            if not done:
                done.append(True)
                self.remote.execute(sql, args)
            return rows

        return mock.patch.object(snapshot, "_fetch_remote", fetch)

    def test_an_edit_between_read_and_write_is_not_overwritten(self):
        self.local_exec("UPDATE tasks SET due_date = '2026-12-14' WHERE id = 'T-001'")
        with self.edit_during_write("UPDATE tasks SET planned_date = '2026-12-11', revision = revision + 1 WHERE id = 'T-001'"):
            snapshot.write_back(self.remote, self.base, self.local)
        t = self.remote_task("T-001")
        self.assertEqual((t["planned_date"], t["due_date"], t["revision"]), ("2026-12-11", "2026-12-14", 3))

    def test_a_task_added_between_read_and_write_keeps_its_id(self):
        self.local_exec("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('T-003', 'Found by the run', 'x', 'x')")
        self.local_exec("UPDATE sync_state SET value = '4' WHERE key = 'next_task_seq'")
        with self.edit_during_write(
            "INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('T-003', 'Added on the website', 'x', 'x')"
        ):
            snapshot.write_back(self.remote, self.base, self.local)
        self.assertEqual(self.remote_task("T-003")["title"], "Added on the website")
        titles = {r["title"] for r in self.remote.execute("SELECT title FROM tasks")}
        self.assertIn("Found by the run", titles)

    def test_a_task_added_between_renumber_and_fetch_is_not_overwritten(self):
        self.local_exec("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('T-003', 'Found by the run', 'x', 'x')")
        self.local_exec("UPDATE sync_state SET value = '4' WHERE key = 'next_task_seq'")
        real_fetch = snapshot._fetch_remote
        inserted = False

        def insert_before_fetch(*a: Any, **k: Any) -> Any:
            nonlocal inserted
            if not inserted:
                inserted = True
                add_task(self.remote, "T-003", "Added by bot", created_by="bot")
                self.remote.execute("INSERT INTO operations(op_id, task_id, at) VALUES ('op-1', 'T-003', 'x')")
                self.remote.execute("UPDATE sync_state SET value = '4' WHERE key = 'next_task_seq'")
            return real_fetch(*a, **k)

        with mock.patch.object(snapshot, "_fetch_remote", insert_before_fetch):
            result = snapshot.write_back(self.remote, self.base, self.local)
        self.assertEqual(result.renumbered, [("T-003", "T-004")])
        self.assertEqual(self.remote_task("T-003")["title"], "Added by bot")
        self.assertEqual(self.remote_task("T-004")["title"], "Found by the run")
        op_task = self.remote.execute(
            "SELECT t.id, t.title FROM operations o JOIN tasks t ON t.id = o.task_id WHERE o.op_id = 'op-1'"
        )[0]
        self.assertEqual((op_task["id"], op_task["title"]), ("T-003", "Added by bot"))

    def test_a_note_dismissed_between_read_and_write_stays_dismissed(self):
        self.remote.execute("INSERT INTO notes (id, type, title, first_seen) VALUES ('I-001', 'info', 'Status', 'x')")
        snapshot.download(self.remote, self.local)
        snapshot.copy(self.local, self.base)
        self.local_exec("UPDATE notes SET title = 'Status, updated' WHERE id = 'I-001'")
        with self.edit_during_write("UPDATE notes SET closed_at = 'now' WHERE id = 'I-001'"):
            snapshot.write_back(self.remote, self.base, self.local)
        row = self.remote.execute("SELECT title, closed_at FROM notes WHERE id = 'I-001'")[0]
        self.assertEqual((row["title"], row["closed_at"]), ("Status, updated", "now"))

    def test_processed_markers_commit_with_their_results(self):
        """A write that fits is one transaction: no task without its processed flag, or the reverse."""
        self.remote.execute(
            "INSERT INTO raw_items (source_key, source_type, item_timestamp, modified_token, payload_json, fetched_at) "
            "VALUES ('chat:1', 'chat', 'x', 'x', '{}', 'x')"
        )
        snapshot.download(self.remote, self.local)
        snapshot.copy(self.local, self.base)
        self.local_exec("UPDATE raw_items SET processed = 1 WHERE source_key = 'chat:1'")
        self.local_exec("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('T-003', 'From chat', 'x', 'x')")
        calls: list[int] = []
        real = self.remote.transaction

        def counting(stmts: Any, *a: Any, **k: Any) -> Any:
            calls.append(len(stmts))
            return real(stmts, *a, **k)

        with mock.patch.object(self.remote, "transaction", counting):
            snapshot.write_back(self.remote, self.base, self.local)
        self.assertEqual(len(calls), 1)

    def test_large_writes_are_chunked(self):
        with closing(sqlite3.connect(self.local)) as conn:
            conn.executemany(
                "INSERT INTO raw_items (source_key, source_type, item_timestamp, modified_token, payload_json, fetched_at) "
                "VALUES (?, 'gmail', 'x', 'x', ?, 'x')",
                [(f"gmail:{i}", json.dumps({"body": "y" * 50})) for i in range(450)],
            )
            conn.commit()
        with mock.patch.object(snapshot, "CHUNK_STATEMENTS", 100):
            result = snapshot.write_back(self.remote, self.base, self.local)
        self.assertEqual(result.written["raw_items"], 450)
        self.assertEqual(self.remote.execute("SELECT count(*) AS n FROM raw_items")[0]["n"], 450)

    def test_retry_after_chunk_conflict_does_not_duplicate_tasks(self):
        self.remote.execute(
            "INSERT INTO raw_items (source_key, source_type, item_timestamp, modified_token, payload_json, fetched_at) "
            "VALUES ('chat:1', 'chat', 'x', 'x', '{}', 'x')"
        )
        self.remote.execute("INSERT INTO notes (id, type, title, first_seen) VALUES ('I-001', 'info', 'Old', 'x')")
        snapshot.download(self.remote, self.local)
        snapshot.copy(self.local, self.base)
        self.local_exec("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('T-003', 'New one', 'x', 'x')")
        self.local_exec("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('T-004', 'New two', 'x', 'x')")
        self.local_exec("UPDATE sync_state SET value = '5' WHERE key = 'next_task_seq'")
        self.local_exec("UPDATE notes SET title = 'Updated' WHERE id = 'I-001'")
        self.local_exec("UPDATE raw_items SET processed = 1 WHERE source_key = 'chat:1'")
        real_tx = self.remote.transaction
        calls = 0

        def conflict_on_second_chunk(stmts: Any, *a: Any, **k: Any) -> Any:
            nonlocal calls
            calls += 1
            if calls == 2:
                # Website dismisses the note after chunk 1 already committed the new tasks.
                self.remote.execute("UPDATE notes SET closed_at = 'now' WHERE id = 'I-001'")
            return real_tx(stmts, *a, **k)

        with mock.patch.object(snapshot, "CHUNK_STATEMENTS", 3), \
                mock.patch.object(self.remote, "transaction", conflict_on_second_chunk):
            result = snapshot.write_back(self.remote, self.base, self.local)
        self.assertEqual(result.renumbered, [])
        titles = [r["title"] for r in self.remote.execute("SELECT title FROM tasks ORDER BY id")]
        self.assertEqual(titles, ["Review the plan", "Send the report", "New one", "New two"])
        self.assertEqual(self.remote.execute("SELECT processed FROM raw_items WHERE source_key = 'chat:1'")[0]["processed"], 1)
        self.assertEqual(self.remote.execute("SELECT closed_at FROM notes WHERE id = 'I-001'")[0]["closed_at"], "now")

    def test_resent_committed_batch_does_not_duplicate_tasks(self):
        self.remote.execute(
            "INSERT INTO raw_items (source_key, source_type, item_timestamp, modified_token, payload_json, fetched_at) "
            "VALUES ('chat:1', 'chat', 'x', 'x', '{}', 'x')"
        )
        snapshot.download(self.remote, self.local)
        snapshot.copy(self.local, self.base)
        self.local_exec("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('T-003', 'From chat', 'x', 'x')")
        self.local_exec("UPDATE sync_state SET value = '4' WHERE key = 'next_task_seq'")
        self.local_exec("UPDATE raw_items SET processed = 1 WHERE source_key = 'chat:1'")
        real_tx = self.remote.transaction
        dropped = False

        def lost_response_resend(stmts: Any, *a: Any, **k: Any) -> Any:
            nonlocal dropped
            if not dropped:
                dropped = True
                # First request commits on the server, response drops, Hrana._post resends the same batch.
                real_tx(stmts, *a, **k)
                return real_tx(stmts, *a, **k)
            return real_tx(stmts, *a, **k)

        with mock.patch.object(self.remote, "transaction", lost_response_resend):
            result = snapshot.write_back(self.remote, self.base, self.local)
        self.assertEqual(result.renumbered, [])
        titles = [r["title"] for r in self.remote.execute("SELECT title FROM tasks ORDER BY id")]
        self.assertEqual(titles, ["Review the plan", "Send the report", "From chat"])
        self.assertEqual(self.remote.execute("SELECT processed FROM raw_items WHERE source_key = 'chat:1'")[0]["processed"], 1)


class Claims(unittest.TestCase):
    def setUp(self):
        self.remote = workspace(Path(tempfile.mkdtemp()))

    def queue(self) -> str:
        run_id = str(uuid.uuid4())
        self.remote.execute(
            "INSERT INTO runs(id, trigger, state, created_at) VALUES (?, 'web', 'dispatched', '2026-12-09T00:00:00+00:00')",
            (run_id,),
        )
        return run_id

    def test_a_run_is_claimed_once(self):
        run_id = self.queue()
        self.assertEqual(refresh.claim(self.remote, run_id, False), (run_id, 1))
        self.assertIsNone(refresh.claim(self.remote, run_id, False))

    def test_manual_run_from_github_creates_one_run(self):
        claimed = refresh.claim(self.remote, "", False)
        self.assertIsNotNone(claimed)
        self.assertIsNone(refresh.claim(self.remote, "", False))
        self.assertEqual(self.remote.execute("SELECT count(*) AS n FROM runs")[0]["n"], 1)

    def test_manual_run_takes_over_a_queued_run(self):
        run_id = self.queue()
        self.assertEqual(refresh.claim(self.remote, "", False), (run_id, 1))

    def test_backstop_schedule_starts_nothing_new(self):
        self.assertIsNone(refresh.claim(self.remote, "", False, only_queued=True))
        run_id = self.queue()
        self.assertEqual(refresh.claim(self.remote, "", False, only_queued=True), (run_id, 1))

    def test_an_expired_run_rejects_the_old_job(self):
        run_id = self.queue()
        _, gen = refresh.claim(self.remote, run_id, False)
        # The Worker's expiry, as in worker/src/runs.ts.
        self.remote.execute("UPDATE runs SET state = 'failed', claim_gen = claim_gen + 1 WHERE id = ?", (run_id,))
        refresh.finish(self.remote, run_id, gen, "succeeded", "", {}, {})
        self.assertEqual(self.remote.execute("SELECT state FROM runs WHERE id = ?", (run_id,))[0]["state"], "failed")
        job = refresh.Job(self.remote, run_id, gen, refresh.Log(False, io.StringIO()), Path(tempfile.mkdtemp()))
        cond, args = job.guard()
        with self.assertRaises(GuardFailed):
            self.remote.transaction([("UPDATE runs SET stage = 'late' WHERE id = ?", [run_id])], cond, args)

    def test_a_failed_run_cannot_be_finished_even_with_its_generation(self):
        run_id = self.queue()
        _, gen = refresh.claim(self.remote, run_id, False)
        self.remote.execute("UPDATE runs SET state = 'failed' WHERE id = ?", (run_id,))
        refresh.finish(self.remote, run_id, gen, "succeeded", "", {}, {})
        self.assertEqual(self.remote.execute("SELECT state FROM runs WHERE id = ?", (run_id,))[0]["state"], "failed")

    def test_stale_lease_is_resumed(self):
        run_id = self.queue()
        refresh.claim(self.remote, run_id, False)
        self.remote.execute("UPDATE runs SET heartbeat_at = '2026-01-01T00:00:00+00:00' WHERE id = ?", (run_id,))
        self.assertEqual(refresh.claim(self.remote, run_id, False), (run_id, 2))


def preset_routes(
    *,
    transcript: list[dict[str, Any]] | None = None,
    extraction: list[dict[str, Any]] | None = None,
    review: list[dict[str, Any]] | None = None,
    context: str = "interactive",
    api_key: str = "fixture-provider-key",
) -> dict[str, Any]:
    default = [{
        "id": "conn-1",
        "name": "OpenCode",
        "provider": "opencode_console",
        "protocol": "chat_completions",
        "model": "deepseek-v4.1-flash",
        "account_id": None,
        "api_key": api_key,
    }]

    def stage(routes: list[dict[str, Any]] | None) -> dict[str, Any] | None:
        chosen = default if routes is None else routes
        return {"preset_id": "preset-1", "preset_name": "Daily Briefing", "routes": chosen} if chosen else None

    return {
        "context": context,
        "stages": {
            "transcript_extraction": stage(transcript),
            "task_note_extraction": stage(extraction),
            "evidence_review": stage(review),
        },
    }


class JobRun(unittest.TestCase):
    """The whole job with the providers replaced, checking logs and final states."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.remote = workspace(self.tmp)
        settings = validate({
            "user": {**DEFAULTS["user"], "name": "Test User", "email": "test@example.com"},
            "github": {**DEFAULTS["github"], "repos": [{"repo": "acme/api", "project": ""}]},
        })
        self.remote.execute(
            "INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, 'x')", (json.dumps(settings),)
        )
        self.run_id = str(uuid.uuid4())
        self.remote.execute("INSERT INTO runs(id, trigger, state, created_at) VALUES (?, 'web', 'dispatched', 'x')", (self.run_id,))
        self.env = {
            "TURSO_DATABASE_URL": "https://example.turso.io", "TURSO_AUTH_TOKEN": "t",
            "BRIEFING_RUN_ID": self.run_id, "GITHUB_TOKEN": "", "JIRA_API_TOKEN": "",
        }
        self.ai_routes: dict[str, Any] | None = None

    def enable_ai(self, routes: dict[str, Any] | None = None, *, api_key: str = "fixture-provider-key") -> None:
        self.env["BRIEFING_API_URL"] = "https://briefing.example.com"
        self.env["BRIEFING_JOB_KEY"] = "wbj_test"
        self.ai_routes = preset_routes(api_key=api_key) if routes is None else routes

    def run_job(self, sync: Any, debug: bool = False) -> tuple[int, str]:
        out = io.StringIO()
        env = {**self.env, "BRIEFING_DEBUG": "true" if debug else "false", "GITHUB_TOKEN": "gh"}
        empty_routes = {
            "context": "interactive",
            "stages": {"transcript_extraction": None, "task_note_extraction": None, "evidence_review": None},
        }
        with mock.patch.dict("os.environ", env), \
                mock.patch.object(refresh, "Hrana", lambda url, token: self.remote), \
                mock.patch("jobs.broker.fetch_ai_routes", lambda api, key, context="interactive": self.ai_routes or empty_routes), \
                mock.patch("app.run_all_syncs", sync), \
                mock.patch("jobs.discover.discover", lambda config: {}), \
                redirect_stdout(out), redirect_stderr(out):
            code = refresh.main()
        return code, out.getvalue()

    def run_row(self) -> dict[str, Any]:
        return self.remote.execute("SELECT * FROM runs WHERE id = ?", (self.run_id,))[0]

    def test_quiet_mode_prints_no_source_text_even_on_a_crash(self):
        def sync(db: Any, config: Any, **_: Any) -> set[str]:
            print(f"[sync] gmail... {SENTINEL}")
            raise RuntimeError(f"provider said {SENTINEL}")

        code, out = self.run_job(sync)
        self.assertEqual(code, 1)
        self.assertNotIn(SENTINEL, out)
        self.assertIn("category=RuntimeError", out)
        self.assertEqual(self.run_row()["state"], "failed")

    def test_quiet_mode_swallows_discovery_output_and_top_level_errors(self):
        import logging
        import warnings

        def noisy_discover(_config: Any) -> dict[str, Any]:
            print(f"print {SENTINEL}")
            logging.warning("log %s", SENTINEL)
            warnings.warn(f"warn {SENTINEL}")
            return {}

        out, err = io.StringIO(), io.StringIO()
        env = {**self.env, "BRIEFING_DEBUG": "false", "GITHUB_TOKEN": "gh"}
        with mock.patch.dict("os.environ", env), \
                mock.patch.object(refresh, "Hrana", lambda url, token: self.remote), \
                mock.patch("app.run_all_syncs", lambda db, config, **_: set()), \
                mock.patch("jobs.discover.discover", noisy_discover), \
                redirect_stdout(out), redirect_stderr(err):
            code = refresh.main()
        self.assertEqual(code, 0)
        self.assertEqual(err.getvalue(), "")
        self.assertNotIn(SENTINEL, out.getvalue())
        self.assertTrue(all(line.startswith("[job] ") for line in out.getvalue().splitlines()))

        # Setup error (bad database URL) logs only a category, no traceback.
        out, err = io.StringIO(), io.StringIO()
        bad_env = {**self.env, "TURSO_DATABASE_URL": f"http://bad/{SENTINEL}", "BRIEFING_DEBUG": "false"}
        with mock.patch.dict("os.environ", bad_env), redirect_stdout(out), redirect_stderr(err):
            code = refresh.main()
        self.assertEqual(code, 1)
        self.assertEqual(err.getvalue(), "")
        self.assertNotIn(SENTINEL, out.getvalue())
        self.assertIn("category=database", out.getvalue())

        # Outdated-fork finish error and TemporaryDirectory cleanup error stay inside quiet mode.
        self.remote.execute("UPDATE meta SET value = '99' WHERE key = 'min_job_version'")
        self.run_id = str(uuid.uuid4())
        self.remote.execute("INSERT INTO runs(id, trigger, state, created_at) VALUES (?, 'web', 'dispatched', 'x')", (self.run_id,))
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict("os.environ", {**env, "BRIEFING_RUN_ID": self.run_id}), \
                mock.patch.object(refresh, "Hrana", lambda url, token: self.remote), \
                mock.patch.object(refresh, "finish", side_effect=DatabaseError(f"boom {SENTINEL}")), \
                redirect_stdout(out), redirect_stderr(err):
            code = refresh.main()
        self.assertEqual(code, 1)
        self.assertEqual(err.getvalue(), "")
        self.assertNotIn(SENTINEL, out.getvalue())
        self.assertIn("category=database", out.getvalue())

        self.remote.execute("UPDATE meta SET value = '1' WHERE key = 'min_job_version'")
        self.run_id = str(uuid.uuid4())
        self.remote.execute("INSERT INTO runs(id, trigger, state, created_at) VALUES (?, 'web', 'dispatched', 'x')", (self.run_id,))

        class FailingCleanupDir:
            def __init__(self, *a: Any, **k: Any):
                self.path = tempfile.mkdtemp()

            def __enter__(self) -> str:
                return self.path

            def __exit__(self, *a: Any) -> None:
                raise OSError(f"cleanup {SENTINEL}")

        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict("os.environ", {**env, "BRIEFING_RUN_ID": self.run_id}), \
                mock.patch.object(refresh, "Hrana", lambda url, token: self.remote), \
                mock.patch("app.run_all_syncs", lambda db, config, **_: set()), \
                mock.patch("jobs.discover.discover", lambda config: {}), \
                mock.patch.object(refresh.tempfile, "TemporaryDirectory", FailingCleanupDir), \
                redirect_stdout(out), redirect_stderr(err):
            code = refresh.main()
        self.assertEqual(code, 1)
        self.assertEqual(err.getvalue(), "")
        self.assertNotIn(SENTINEL, out.getvalue())
        self.assertTrue(all(line.startswith("[job] ") for line in out.getvalue().splitlines()))

    def test_debug_mode_prints_engine_output_and_is_marked(self):
        def sync(db: Any, config: Any, **_: Any) -> set[str]:
            print(f"[sync] {SENTINEL}")
            return set()

        _, out = self.run_job(sync, debug=True)
        self.assertIn(SENTINEL, out)
        self.assertEqual(self.run_row()["debug"], 1)

    def test_run_saves_tasks_and_reports_sources(self):
        def sync(db: Any, config: Any, **_: Any) -> set[str]:
            with db.connect() as conn:
                conn.execute(
                    "INSERT INTO tasks (id, title, created_at, updated_at) VALUES (?, ?, 'x', 'x')",
                    (db.allocate_task_id(conn), "Found by the run"),
                )
            db.set_sync_value("source_ok:github", "2026-12-09T00:00:00+00:00")
            return {"github"}

        code, out = self.run_job(sync)
        self.assertEqual(code, 0)
        row = self.run_row()
        self.assertEqual(row["state"], "partial")  # Google is not connected and AI has no key.
        sources = json.loads(row["sources_json"])
        self.assertEqual(sources["github"]["state"], "ok")
        self.assertEqual(sources["gmail"]["state"], "needs_connection")
        self.assertEqual(sources["ai"]["state"], "not_configured")
        self.assertEqual(self.remote.execute("SELECT title FROM tasks")[0]["title"], "Found by the run")
        self.assertNotIn("Found by the run", out)

    def backfill_seen(self) -> list[Any]:
        seen: list[Any] = []

        def sync(db: Any, config: Any, since_dt: Any = None) -> set[str]:
            seen.append(since_dt)
            return set()

        self.run_job(sync)
        return seen

    def test_first_run_reads_back_the_initial_backfill_days(self):
        seen = self.backfill_seen()
        self.assertIsNotNone(seen[0])
        days = (datetime.now(timezone.utc) - seen[0]).days
        self.assertIn(days, (29, 30))
        self.assertEqual(self.run_row()["backfill_days"], 30)

    def test_later_runs_read_only_what_is_new(self):
        self.remote.execute("INSERT INTO runs(id, trigger, state, created_at) VALUES ('old', 'web', 'succeeded', 'x')")
        self.assertEqual(self.backfill_seen(), [None])

    def test_source_connected_later_gets_first_run_backfill(self):
        self.remote.execute("INSERT INTO runs(id, trigger, state, created_at) VALUES ('old', 'web', 'partial', 'x')")
        self.remote.execute("UPDATE google_connection SET status = 'connected', generation = 1 WHERE id = 1")
        self.remote.execute("INSERT INTO sync_state(key, value) VALUES ('last_sync_gmail', '2026-12-08T00:00:00+00:00')")
        self.env["BRIEFING_API_URL"] = "https://briefing.example.com"
        self.env["BRIEFING_JOB_KEY"] = "wbj_test"
        seen = self.backfill_seen()
        self.assertIsNotNone(seen[0])
        self.assertIn((datetime.now(timezone.utc) - seen[0]).days, (29, 30))
        self.assertEqual(self.run_row()["backfill_days"], 30)

        # Once all enabled cursor sources have a read position, later runs read only what is new.
        self.remote.execute("INSERT INTO sync_state(key, value) VALUES ('last_sync_chat', '2026-12-08T00:00:00+00:00')")
        self.remote.execute("INSERT INTO sync_state(key, value) VALUES ('last_sync_drive', '2026-12-08T00:00:00+00:00')")
        self.run_id = str(uuid.uuid4())
        self.remote.execute("INSERT INTO runs(id, trigger, state, created_at) VALUES (?, 'web', 'dispatched', 'x')", (self.run_id,))
        self.env["BRIEFING_RUN_ID"] = self.run_id
        self.assertEqual(self.backfill_seen(), [None])

    def test_a_source_that_never_saves_a_position_is_backfilled_once(self):
        # Gmail keeps failing, so it never saves a read position; it must not re-read 30 days every run.
        self.remote.execute("INSERT INTO runs(id, trigger, state, created_at) VALUES ('old', 'web', 'partial', 'x')")
        self.remote.execute("UPDATE google_connection SET status = 'connected', generation = 1 WHERE id = 1")
        self.env["BRIEFING_API_URL"] = "https://briefing.example.com"
        self.env["BRIEFING_JOB_KEY"] = "wbj_test"
        self.assertIsNotNone(self.backfill_seen()[0])
        self.run_id = str(uuid.uuid4())
        self.remote.execute("INSERT INTO runs(id, trigger, state, created_at) VALUES (?, 'web', 'dispatched', 'x')", (self.run_id,))
        self.env["BRIEFING_RUN_ID"] = self.run_id
        self.assertEqual(self.backfill_seen(), [None])

    def test_a_requested_backfill_is_used(self):
        self.remote.execute("INSERT INTO runs(id, trigger, state, created_at) VALUES ('old', 'web', 'succeeded', 'x')")
        self.remote.execute("UPDATE runs SET backfill_days = 7 WHERE id = ?", (self.run_id,))
        seen = self.backfill_seen()
        self.assertIn((datetime.now(timezone.utc) - seen[0]).days, (6, 7))

    def test_initial_backfill_can_be_turned_off(self):
        data = json.loads(self.remote.execute("SELECT data_json FROM settings")[0]["data_json"])
        data["collector"]["initial_backfill_days"] = 0
        self.remote.execute("UPDATE settings SET data_json = ?", (json.dumps(data),))
        self.assertEqual(self.backfill_seen(), [None])

    def test_a_model_outage_keeps_synced_data_and_finishes_partial(self):
        def sync(db: Any, config: Any, **_: Any) -> set[str]:
            with db.connect() as conn:
                conn.execute("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('T-001', 'Synced', 'x', 'x')")
            return set()

        def outage(*_: Any, **__: Any) -> None:
            raise RuntimeError(f"flash-lite: 503 UNAVAILABLE {SENTINEL}")

        self.enable_ai()
        with mock.patch("app.extract_pending_transcripts", outage):
            code, out = self.run_job(sync)
        self.assertEqual(code, 0)
        row = self.run_row()
        self.assertEqual(row["state"], "partial")
        self.assertEqual(json.loads(row["sources_json"])["ai"]["state"], "failed")
        self.assertEqual(self.remote.execute("SELECT title FROM tasks")[0]["title"], "Synced")
        self.assertNotIn(SENTINEL, out)

    def test_the_private_run_log_keeps_failures_not_progress(self):
        def sync(db: Any, config: Any, **_: Any) -> set[str]:
            print("[sync] gmail: 120 new message(s)")
            print(f"       [github] HTTP 503, retrying in 5.0s... token=ghp_{SENTINEL}")
            return set()

        def outage(*_: Any, **__: Any) -> None:
            raise RuntimeError(f"hydrogen: 503 UNAVAILABLE high demand {SENTINEL}")

        self.enable_ai(api_key="provider-secret-value")
        with mock.patch("app.extract_pending_transcripts", outage):
            code, out = self.run_job(sync)
        self.assertEqual(code, 0)
        log = self.run_row()["log"]
        self.assertIn("stage=claim", log)
        self.assertIn("hydrogen: 503 UNAVAILABLE high demand", log)
        self.assertIn("[github] HTTP 503, retrying", log)
        self.assertIn("token=***", log)
        self.assertNotIn("provider-secret-value", log)
        self.assertNotIn("120 new message", log)  # progress, not trouble
        self.assertNotIn(f"ghp_{SENTINEL}", log)
        # The public output is unchanged: no details there.
        self.assertNotIn("high demand", out)
        self.assertNotIn(SENTINEL, out)

    def test_the_private_log_is_capped_and_redacts_secrets(self):
        with mock.patch.dict("os.environ", {"GEMINI_API_KEY": "AIzaSecretValue123"}):
            private = refresh.RunLog()
            for i in range(1000):
                private.add(f"line {i} failed with AIzaSecretValue123 and Bearer abc.def")
            text = private.text()
        lines = text.splitlines()
        self.assertEqual(len(lines), refresh.LOG_HEAD + refresh.LOG_TAIL + 1)
        self.assertIn("700 line(s) skipped", text)
        self.assertIn("line 999 failed", lines[-1])
        self.assertNotIn("AIzaSecretValue123", text)
        self.assertNotIn("abc.def", text)

    def test_only_the_newest_runs_keep_their_log(self):
        for i in range(refresh.LOG_KEEP_RUNS + 3):
            self.remote.execute(
                "INSERT INTO runs(id, trigger, state, created_at, log) VALUES (?, 'web', 'succeeded', ?, 'old log')",
                (f"old-{i:02d}", f"2026-01-{i + 1:02d}T00:00:00Z"),
            )
        self.run_job(lambda db, config, **_: set())
        kept = self.remote.execute("SELECT count(*) AS n FROM runs WHERE log <> ''")[0]["n"]
        self.assertEqual(kept, refresh.LOG_KEEP_RUNS)
        self.assertNotEqual(self.run_row()["log"], "")

    def test_model_outage_stops_after_first_transcript(self):
        for fid in ("tr-1", "tr-2", "tr-3"):
            self.remote.execute(
                "INSERT INTO transcripts(file_id, title, modified_time, raw_markdown, status, updated_at) "
                "VALUES (?, ?, '2026-12-08T10:00:00+00:00', 'Ana: hi', 'pending_extraction', 'x')",
                (fid, f"Meeting {fid}"),
            )
        calls: list[str] = []

        class FailingClient:
            def __init__(self, spec: Any, counter: Any, **_: Any):
                self.spec = spec
                self.counter = counter

            def generate(self, *_: Any, **__: Any) -> Any:
                calls.append("gen")
                raise RuntimeError("flash-lite: 503 UNAVAILABLE")

        self.enable_ai()
        with mock.patch("core.llm.LLMClient", FailingClient):
            code, _ = self.run_job(lambda db, config, **_: set())
        self.assertEqual(code, 0)
        self.assertEqual(len(calls), 1)
        row = self.run_row()
        self.assertEqual(row["state"], "partial")
        self.assertEqual(json.loads(row["sources_json"])["ai"]["state"], "failed")

    def test_tiny_chunk_size_reports_ai_problem_and_keeps_sync(self):
        def sync(db: Any, config: Any, **_: Any) -> set[str]:
            with db.connect() as conn:
                conn.execute("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('T-001', 'Synced', 'x', 'x')")
            return set()

        from types import SimpleNamespace

        self.enable_ai()
        with mock.patch("core.llm.LLMClient", lambda spec, counter, **_: SimpleNamespace(spec=spec, counter=counter)), \
                mock.patch("app.chunk_budget", side_effect=ValueError("chunk.input_tokens is too small")):
            code, out = self.run_job(sync)
        self.assertEqual(code, 0)
        row = self.run_row()
        self.assertEqual(row["state"], "partial")
        ai = json.loads(row["sources_json"])["ai"]
        self.assertEqual(ai["state"], "failed")
        self.assertIn("too small", ai["detail"].lower())
        self.assertIn("category=chunk_too_small", out)
        self.assertEqual(self.remote.execute("SELECT title FROM tasks")[0]["title"], "Synced")

    def run_ai(self, outcomes: list[Any]) -> tuple[dict[str, Any], list[str]]:
        """Runs the AI stage over len(outcomes) chunks; each outcome is None, or an exception to raise."""
        from core.extract import PatchError  # noqa: F401  (outcomes may hold one)

        calls: list[str] = []

        def process(*_: Any, **__: Any) -> None:
            outcome = outcomes[len(calls)]
            calls.append("chunk")
            if outcome is not None:
                raise outcome

        def preflight(*_: Any, **__: Any) -> None:
            raise AssertionError("the hosted job must not refuse a backlog up front")

        from types import SimpleNamespace

        self.enable_ai()
        batches = [("B-1", "prompt")] * len(outcomes)
        with mock.patch(
                "core.llm.LLMClient",
                lambda spec, counter, **_: SimpleNamespace(spec=spec, counter=counter, count_tokens=lambda t: len(t) // 4),
            ), \
                mock.patch("core.extract.next_batch", side_effect=[*batches, None]), \
                mock.patch("app.chunk_budget", return_value=1000), mock.patch("app.process_chunk", process), \
                mock.patch("app.review_open"), mock.patch("app.preflight", preflight):
            self.run_job(lambda db, config, **_: set())
        return self.run_row(), calls

    def test_meeting_checkpoints_resume_on_a_new_runner_after_quota(self):
        from dataclasses import replace

        from core import extract
        from core.groups import estimate_tokens
        from core.llm import LLMResult
        from core.models import DailyLimitReached

        self.remote.execute(
            "INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,extracted_yaml,status,updated_at) "
            "VALUES ('F','Planning','2026-12-01T10:00:00Z','raw',?,'extracted','now')",
            ("summary: Start\ndecisions: [One, Two, Three, Four]\n",),
        )
        seen = []
        first_run = True

        class Model:
            def __init__(self, spec, counter, **_):
                self.spec = replace(spec, chunk_output=60)
                self.counter = counter

            count_tokens = staticmethod(estimate_tokens)

            def generate(self, history, **_):
                data = json.loads(history[0][1].split("\nDATA\n", 1)[1])
                if "groups" not in data:
                    return LLMResult('{"verdicts":[]}')
                if first_run and seen:
                    raise DailyLimitReached("Synthetic daily cap")
                ms = [m for g in data["groups"] for m in g["messages"]]
                seen.extend(m["text"] for m in ms)
                reply = {"batch_id": data["batch_id"], **{s: [] for s in extract.SECTIONS},
                         "ignored": {"handled": [m["a"] for m in ms]}}
                return LLMResult(json.dumps(reply))

        self.enable_ai()
        with mock.patch("core.llm.LLMClient", Model):
            code, _ = self.run_job(lambda *a, **kw: set())
            self.assertEqual(code, 0)
            self.assertEqual((json.loads(self.run_row()["sources_json"])["ai"]["state"], seen), ("quota", ["Start", "One"]))
            self.assertEqual(self.remote.execute("SELECT status FROM transcripts")[0]["status"], "partially_bundled")
            first_run = False
            self.run_id = self.env["BRIEFING_RUN_ID"] = str(uuid.uuid4())
            self.remote.execute("INSERT INTO runs(id,trigger,state,created_at) VALUES (?,'web','dispatched','now')", (self.run_id,))
            code, _ = self.run_job(lambda *a, **kw: set())
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(self.run_row()["sources_json"])["ai"]["state"], "ok")
        self.assertEqual((seen, self.remote.execute("SELECT status FROM transcripts")[0]["status"]),
                         (["Start", "One", "Two", "Three", "Four"], "bundled"))

    def test_pending_review_survives_interrupted_and_skipped_runs_without_new_input(self):
        from core import extract
        from core.groups import estimate_tokens
        from core.llm import LLMResult
        from core.models import DailyLimitReached

        add_task(self.remote, "T-001", "Share blueprint")
        self.enable_ai()
        calls = []
        replies = iter([DailyLimitReached("cap"), RuntimeError("busy"), "invalid", '{"verdicts":[]}',
                        '{"verdicts":[{"id":"T-001","verdict":"keep"}]}'])

        def marker():
            return self.remote.execute("SELECT value FROM sync_state WHERE key = ?", (refresh.REVIEW_PENDING,))

        class Model:
            def __init__(self, spec, counter, **_):
                self.spec = spec
                self.counter = counter

            count_tokens = staticmethod(estimate_tokens)

            def generate(self, history, **_):
                data = json.loads(history[0][1].split("\nDATA\n", 1)[1])
                if "groups" in data:
                    calls.append(("extract", marker()))
                    ms = [m["a"] for g in data["groups"] for m in g["messages"]]
                    reply = {"batch_id": data["batch_id"], **{s: [] for s in extract.SECTIONS}, "ignored": {"handled": ms}}
                    return LLMResult(json.dumps(reply))
                calls.append(("review", marker()))
                reply = next(replies)
                if isinstance(reply, Exception):
                    raise reply
                return LLMResult(reply)

        def run(expected, pending, skip=False):
            self.env["BRIEFING_SKIP_BRIEFING"] = "true" if skip else "false"
            with mock.patch("core.llm.LLMClient", Model):
                code, _ = self.run_job(lambda *a, **kw: set())
            row = self.run_row()
            self.assertEqual((code, json.loads(row["sources_json"])["ai"]["state"]), (0, expected))
            self.assertEqual(json.loads(row["counts_json"])["pending_ai"], 0)
            self.assertEqual("Evidence review pending" in json.loads(row["sources_json"])["ai"]["detail"], bool(pending))
            if pending:
                self.assertEqual(row["state"], "partial")
                self.assertEqual(marker(), [{"value": "1"}])
            self.run_id = self.env["BRIEFING_RUN_ID"] = str(uuid.uuid4())
            self.remote.execute("INSERT INTO runs(id,trigger,state,created_at) VALUES (?,'web','dispatched','now')", (self.run_id,))

        run("ok", 0)
        self.assertEqual((calls, marker()), ([], []))
        self.remote.execute(
            "INSERT INTO raw_items (source_key, source_type, thread_id, container, item_timestamp, "
            "modified_token, payload_json, processed, fetched_at) "
            "VALUES ('chat:m1', 'chat', 't1', 'Team (SPACE)', '2026-12-08T10:00:00+00:00', 'm', ?, 0, 'x')",
            (json.dumps({"sender": "Ana", "text": "Morning", "channel_role": "work"}),),
        )
        run("quota", 1)
        self.assertEqual(self.remote.execute("SELECT processed FROM raw_items"), [{"processed": 1}])
        run("partial", 1, skip=True)
        self.assertEqual(len(calls), 2)
        run("failed", 1)
        run("partial", 1)
        run("partial", 1)
        run("ok", 0)
        self.assertEqual(marker(), [{"value": "0"}])
        run("ok", 0)
        self.assertEqual(calls, [(stage, [{"value": "1"}]) for stage in ["extract"] + ["review"] * 5])

    def test_hosted_review_scopes_each_verdict_and_rechecks_duplicate_survivor_at_checkpoint(self):
        from core import extract
        from core.groups import estimate_tokens
        from core.llm import LLMResult
        from test_review_evidence import message, stamp, wait

        a, b = "chat:spaces/A/messages/ask", "chat:spaces/B/messages/ask"
        add_task(self.remote, "T-001", "Share blueprint", sources_json=json.dumps([a]))
        add_task(self.remote, "T-002", "Measure gasket", sources_json=json.dumps([b]))
        wait(self.remote, "W-001", "Await plan")
        wait(self.remote, "W-002", "Await project plan")
        stages = []
        class Model:
            def __init__(self, spec, counter, **_):
                self.spec = spec
                self.counter = counter

            count_tokens = staticmethod(estimate_tokens)

            def generate(self, history, **_):
                data = json.loads(history[0][1].split("\nDATA\n", 1)[1])
                if "groups" in data:
                    stages.append("extract")
                    ms = [m["a"] for g in data["groups"] for m in g["messages"]]
                    reply = {"batch_id": data["batch_id"], **{s: [] for s in extract.SECTIONS}, "ignored": {"handled": ms}}
                else:
                    stages.append("review")
                    items = {i["id"]: i for i in data["items"]}
                    alias = items["T-001"]["later"][0]["a"]
                    reply = {"verdicts": [{"id": i, "verdict": "done", "proof": alias} for i in ("T-001", "T-002")]
                             + [{"id": "W-001", "verdict": "duplicate", "duplicate_of": "W-002"},
                                {"id": "W-002", "verdict": "keep"}]}
                return LLMResult(json.dumps(reply))

        def sync(db, config, **_):
            message(db, a, "Share blueprint", stamp("08:00"), "Ana")
            message(db, "chat:spaces/A/messages/answer", "Uploaded", stamp("09:00"), "Test User")
            message(db, b, "Measure gasket", stamp("10:00"), "Ana")
            db.upsert_raw_item(source_key="chat:spaces/Z/messages/trigger", source_type="chat", thread_id="tZ", container="Other",
                               item_timestamp=stamp("07:00"), modified_token="1", payload={"text": "Morning", "sender": "Ana"})
            return set()

        send = self.remote.transaction
        def interleave(stmts, guard=None, guard_args=()):
            if "edit" not in stages and any("FROM notes WHERE closed_at IS NULL" in sql for sql, _ in stmts):
                self.remote.execute("UPDATE notes SET closed_at='website' WHERE id='W-002'")
                stages.append("edit")
            return send(stmts, guard, guard_args)

        self.enable_ai()
        with mock.patch("core.llm.LLMClient", Model), mock.patch.object(self.remote, "transaction", interleave):
            code, _ = self.run_job(sync)
        self.assertEqual((code, json.loads(self.run_row()["sources_json"])["ai"]["state"], stages), (0, "ok", ["extract", "review", "edit"]))
        self.assertEqual(self.remote.execute("SELECT status FROM tasks ORDER BY id"), [{"status": "completed"}, {"status": "open"}])
        self.assertEqual(self.remote.execute("SELECT closed_at FROM notes ORDER BY id"), [{"closed_at": None}, {"closed_at": "website"}])

    def test_a_backlog_bigger_than_the_allowance_makes_progress(self):
        from core.models import DailyLimitReached

        row, calls = self.run_ai([None, None, DailyLimitReached("limit"), None])
        self.assertEqual(calls, ["chunk", "chunk", "chunk"])
        self.assertEqual(row["state"], "partial")
        self.assertEqual(json.loads(row["sources_json"])["ai"]["state"], "quota")

    def test_a_rejected_chunk_is_reported_not_hidden(self):
        from core.extract import PatchError

        row, calls = self.run_ai([None, PatchError("bad reply")])
        self.assertEqual(len(calls), 2)
        ai = json.loads(row["sources_json"])["ai"]
        self.assertEqual((row["state"], ai["state"]), ("partial", "partial"))
        self.assertIn("1 chunk", ai["detail"])

    def test_partly_rejected_ai_reply_is_reported_partial(self):
        from core.llm import LLMResult

        for n, text in ((1, "Can you send the budget today?"), (2, "Also review the vendor contract")):
            self.remote.execute(
                "INSERT INTO raw_items (source_key, source_type, thread_id, container, item_timestamp, "
                "modified_token, payload_json, processed, fetched_at) "
                "VALUES (?, 'chat', ?, 'Team (SPACE)', '2026-12-08T10:00:00+00:00', 'm', ?, 0, 'x')",
                (f"chat:m{n}", f"t{n}", json.dumps({"sender": "Ana", "text": text, "channel_role": "work"})),
            )

        class SalvageClient:
            def __init__(self, spec: Any, counter: Any, **_: Any):
                self.spec = spec
                self.counter = counter

            def count_tokens(self, text: str) -> int:
                return len(text) // 4

            def generate(self, messages: Any, step: str = "", schema: Any = None) -> LLMResult:
                import re

                m = re.search(r'"batch_id":"([^"]+)"', messages[0][1])
                if not m:
                    return LLMResult('{"done":[],"still_open":[]}')
                bid = m.group(1)
                # c1 is valid; c2 has an invalid kind so salvage saves c1 and leaves c2 pending.
                reply = {
                    "batch_id": bid,
                    "new_tasks": [
                        {"kind": "task", "title": "Send the budget", "project": "General", "evidence": ["c1"]},
                        {"kind": "bogus_kind", "title": "Bad entry", "project": "General", "evidence": ["c2"]},
                    ],
                }
                return LLMResult(json.dumps(reply))

        self.enable_ai()
        with mock.patch("core.llm.LLMClient", SalvageClient), \
                mock.patch("app.review_open", return_value=True):
            code, _ = self.run_job(lambda db, config, **_: set())
        self.assertEqual(code, 0)
        row = self.run_row()
        ai = json.loads(row["sources_json"])["ai"]
        self.assertEqual((row["state"], ai["state"]), ("partial", "partial"))
        self.assertIn("1 item", ai["detail"])
        self.assertEqual([r["title"] for r in self.remote.execute("SELECT title FROM tasks")], ["Send the budget"])
        raw = {r["source_key"]: r["processed"] for r in self.remote.execute("SELECT source_key, processed FROM raw_items")}
        self.assertEqual(raw, {"chat:m1": 1, "chat:m2": 0})

    def test_an_exhausted_allowance_skips_the_model(self):
        from core.models import DailyLimitReached

        with mock.patch("core.models.DailyCounter.left", lambda self, spec: 0):
            row, calls = self.run_ai([DailyLimitReached("never called")])
        self.assertEqual(calls, [])
        self.assertEqual(json.loads(row["sources_json"])["ai"]["state"], "quota")

    def test_outdated_fork_writes_nothing_else(self):
        self.remote.execute("UPDATE meta SET value = '99' WHERE key = 'min_job_version'")
        code, out = self.run_job(lambda db, config, **_: set())
        self.assertEqual(code, 1)
        self.assertEqual(self.run_row()["state"], "needs_update")
        self.assertEqual(self.remote.execute("SELECT count(*) AS n FROM tasks")[0]["n"], 0)

    def test_missing_settings_fail_with_a_clear_problem(self):
        self.remote.execute("DELETE FROM settings")
        code, _ = self.run_job(lambda db, config, **_: set())
        self.assertEqual(code, 1)
        self.assertIn("settings", self.run_row()["problem"].lower())

    def test_obsolete_setting_key_in_db_is_dropped_on_load(self):
        data = json.loads(self.remote.execute("SELECT data_json FROM settings")[0]["data_json"])
        data["obsolete_flag"] = True
        data["user"]["timezone"] = "Asia/Dhaka"
        data["user"]["legacy_field"] = "old"
        self.remote.execute("UPDATE settings SET data_json = ?", (json.dumps(data),))
        seen_tz: list[str] = []

        def sync(db: Any, config: Any, **_: Any) -> set[str]:
            seen_tz.append(config["user"]["timezone"])
            return set()

        code, _ = self.run_job(sync)
        self.assertEqual(code, 0)
        self.assertEqual(seen_tz, ["Asia/Dhaka"])


if __name__ == "__main__":
    unittest.main()


def tearDownModule() -> None:
    for conn in OPEN:
        conn.close()


class InfoRole(unittest.TestCase):
    def test_info_spaces_resolve_to_the_info_role(self):
        from connectors.chat import resolve_chat_role

        cfg = {"channels": {"work": ["Team"], "info": ["Platform status"]}}
        self.assertEqual(resolve_chat_role(cfg, space_type="SPACE", display_name="Platform status"), "info")
        self.assertEqual(resolve_chat_role(cfg, space_type="SPACE", display_name="Team"), "work")
        self.assertIsNone(resolve_chat_role(cfg, space_type="SPACE", display_name="Random"))

    def test_info_channels_round_trip_through_settings(self):
        s = validate({"chat": {"channels": {"info": ["Platform status"]}}})
        self.assertEqual(build_config(s, "/tmp/w")["chat"]["channels"]["info"], ["Platform status"])
        self.assertEqual(s["chat"]["channels"]["work"], [])


class JiraPin(unittest.TestCase):
    """The Jira token is sent only to the site the runner repository pinned in JIRA_SITE."""

    def mark(self, site: str, pinned: str) -> tuple[dict[str, Any], dict[str, Any]]:
        config = build_config(validate({"jira": {**DEFAULTS["jira"], "base_url": site}}), "/tmp/w")
        job = refresh.Job(mock.Mock(), "r", 1, refresh.Log(False, io.StringIO()), Path(tempfile.mkdtemp()))
        env = {"JIRA_API_TOKEN": "t", "JIRA_SITE": pinned, "GITHUB_TOKEN": ""}
        with mock.patch.dict("os.environ", env):
            job.mark_unconfigured(config)
        return config, job.sources

    def test_matching_site_is_used(self):
        config, sources = self.mark("https://acme.atlassian.net", "https://ACME.atlassian.net/")
        self.assertTrue(config["jira"]["enabled"])
        self.assertNotIn("jira", sources)

    def test_another_site_never_gets_the_token(self):
        config, sources = self.mark("https://evil.example.com", "https://acme.atlassian.net")
        self.assertFalse(config["jira"]["enabled"])
        self.assertEqual(sources["jira"]["state"], "blocked")

    def test_an_unpinned_runner_does_not_send_the_token(self):
        config, sources = self.mark("https://acme.atlassian.net", "")
        self.assertFalse(config["jira"]["enabled"])
        self.assertEqual(sources["jira"]["state"], "not_configured")

    def test_redirects_to_another_host_are_not_followed(self):
        from connectors.rate_limit import _SameHostRedirects

        handler = _SameHostRedirects()
        req = urllib.request.Request("https://acme.atlassian.net/rest/api/3/search", headers={"Authorization": "x"})
        self.assertIsNone(handler.redirect_request(req, None, 302, "Found", {}, "https://evil.example.com/"))
        same = handler.redirect_request(req, None, 302, "Found", {}, "https://acme.atlassian.net/other")
        self.assertIsNotNone(same)


class Discovery(unittest.TestCase):
    def setUp(self):
        self.remote = workspace(Path(tempfile.mkdtemp()))
        self.remote.execute(
            "INSERT INTO runs(id, trigger, state, created_at, claim_gen) VALUES ('r1', 'web', 'running', 'x', 1)"
        )
        self.remote.execute(
            "INSERT INTO discovered_options(kind, value, label, found_at, run_id) VALUES ('github_repo', 'old/repo', '', 'x', 'r0'), "
            "('jira_project', 'OLD', '', 'x', 'r0')"
        )

    def save(self, config: dict[str, Any], found: dict[str, Any]) -> set[tuple[str, str]]:
        job = refresh.Job(self.remote, "r1", 1, refresh.Log(False, io.StringIO()), Path(tempfile.mkdtemp()))
        with mock.patch("jobs.discover.discover", lambda c: found):
            job.save_discovered(config)
        return {(r["kind"], r["value"]) for r in self.remote.execute("SELECT kind, value FROM discovered_options")}

    def config(self, github: bool, jira: bool) -> dict[str, Any]:
        return {"github": {"enabled": github}, "jira": {"enabled": jira}}

    def test_a_complete_listing_replaces_the_old_one(self):
        from jobs.discover import Listing

        got = self.save(self.config(True, True), {"github_repo": Listing([("new/repo", "")], True)})
        self.assertIn(("github_repo", "new/repo"), got)
        self.assertNotIn(("github_repo", "old/repo"), got)
        self.assertIn(("jira_project", "OLD"), got)  # Jira's listing failed: kept.

    def test_a_source_turned_off_offers_nothing(self):
        got = self.save(self.config(True, False), {})
        self.assertNotIn(("jira_project", "OLD"), got)
        self.assertIn(("github_repo", "old/repo"), got)

    def test_discovery_skips_sources_that_are_off(self):
        from jobs import discover

        with mock.patch.object(discover, "github_repos", side_effect=AssertionError("called")), \
                mock.patch.object(discover, "jira_options", side_effect=AssertionError("called")):
            self.assertEqual(discover.discover(self.config(False, False)), {})

    def test_github_with_no_repos_chosen_still_discovers_repos(self):
        from jobs import discover

        settings = validate({
            "user": {**DEFAULTS["user"], "name": "Test User", "email": "test@example.com"},
            "github": {**DEFAULTS["github"], "enabled": True, "repos": []},
            "jira": {**DEFAULTS["jira"], "enabled": True, "base_url": "https://evil.example.com"},
        })
        config = build_config(settings, "/tmp/w")
        job = refresh.Job(self.remote, "r1", 1, refresh.Log(False, io.StringIO()), Path(tempfile.mkdtemp()))
        env = {"GITHUB_TOKEN": "gh", "JIRA_API_TOKEN": "jt", "JIRA_SITE": "https://acme.atlassian.net"}
        with mock.patch.dict("os.environ", env):
            job.mark_unconfigured(config)
            self.assertFalse(config["github"]["enabled"])
            self.assertEqual(job.sources["github"]["state"], "not_configured")
            self.assertEqual(job.sources["jira"]["state"], "blocked")
            with mock.patch.object(discover, "github_repos", return_value=discover.Listing([("acme/web", "Main app")], True)), \
                    mock.patch.object(discover, "jira_options", side_effect=AssertionError("blocked jira called")):
                job.save_discovered(config)
        got = {(r["kind"], r["value"]) for r in self.remote.execute("SELECT kind, value FROM discovered_options")}
        self.assertIn(("github_repo", "acme/web"), got)
        self.assertNotIn(("jira_project", "OLD"), got)

    def test_expired_claim_writes_no_discovered_options(self):
        from jobs.discover import Listing

        self.remote.execute("UPDATE runs SET state = 'failed', claim_gen = 2 WHERE id = 'r1'")
        with self.assertRaises(GuardFailed):
            self.save(self.config(True, False), {"github_repo": Listing([("new/repo", "")], True)})
        got = {(r["kind"], r["value"]) for r in self.remote.execute("SELECT kind, value FROM discovered_options")}
        self.assertEqual(got, {("github_repo", "old/repo"), ("jira_project", "OLD")})

    def test_capped_listing_keeps_older_entries(self):
        from jobs import discover

        full_page = [{"full_name": f"acme/r{i}", "description": ""} for i in range(100)]
        with mock.patch.dict("os.environ", {"GITHUB_TOKEN": "gh"}), \
                mock.patch.object(discover, "_get", return_value=full_page):
            listing = discover.github_repos()
        self.assertFalse(listing.complete)
        got = self.save(self.config(True, True), {"github_repo": discover.Listing([("new/repo", "")], False)})
        self.assertIn(("github_repo", "new/repo"), got)
        self.assertIn(("github_repo", "old/repo"), got)


class AdminImport(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.ctl = FakeHrana(self.tmp / "control.db")
        OPEN.append(self.ctl.conn)
        migrate.apply(self.ctl, "control")
        self.ws = workspace(self.tmp)
        self.ctl.execute(
            "INSERT INTO users(id, email, name, db_name, db_url, created_at) "
            "VALUES ('u1', 'test@example.com', 'Test', 'wb-u-1', 'https://ws.turso.io', 'x')"
        )
        self.source = self.tmp / "local-source.db"
        from core.db import WorkspaceDB

        db = WorkspaceDB(self.source, self.tmp / "backups")
        with db.connect() as conn:
            conn.execute(
                "INSERT INTO tasks (id, title, created_at, updated_at) "
                "VALUES ('T-001', 'Imported task', '2026-12-01T00:00:00+00:00', '2026-12-01T00:00:00+00:00')"
            )
            conn.execute("UPDATE sync_state SET value = '2' WHERE key = 'next_task_seq'")

    def run_import(self, config: str = "") -> None:
        import argparse
        from jobs import admin

        platform = mock.Mock()
        platform.group_db.return_value = self.ws
        args = argparse.Namespace(
            email="test@example.com",
            db=str(self.source),
            config=config,
            usage=str(self.tmp / "missing-usage.json"),
        )
        with mock.patch.object(admin, "control", return_value=self.ctl), redirect_stdout(io.StringIO()):
            admin.cmd_import(platform, args)

    def test_import_refuses_currency_change_before_importing_engine_rows(self):
        self.ws.execute(
            "INSERT INTO money_accounts(id,name,type,currency,opening_balance_minor,created_at,updated_at) "
            "VALUES ('ACC-001','Cash','cash','BDT',975,'old','old')"
        )
        config = self.tmp / "import.yaml"
        config.write_text("money:\n  currency: USD\n", encoding="utf-8")
        with self.assertRaisesRegex(SystemExit, "base currency"):
            self.run_import(str(config))
        self.assertEqual(self.ws.execute("SELECT * FROM tasks"), [])
        self.assertEqual(self.ws.execute("SELECT * FROM settings"), [])
        self.assertEqual(self.ws.execute("SELECT currency, opening_balance_minor FROM money_accounts"),
                         [{"currency": "BDT", "opening_balance_minor": 975}])
        config.write_text("money:\n  currency: BDT\n", encoding="utf-8")
        self.run_import(str(config))
        self.assertEqual(self.ws.execute("SELECT id FROM tasks"), [{"id": "T-001"}])

    def test_enrolled_config_import_uses_web_settings_even_if_workspace_mirror_is_missing(self):
        self.ctl.execute("INSERT INTO ai_runtime_workspaces VALUES('w','u1',1,1)")
        self.ctl.execute("INSERT INTO ai_hosted_installations VALUES('w',1,'r','1','2','t','c','d','a',1,1,999)")
        config = self.tmp / "import.yaml"
        config.write_text("money:\n  currency: BDT\n", encoding="utf-8")
        for mirror in (False, True):
            if mirror:
                self.ctl.execute("DELETE FROM ai_hosted_installations")
                self.ws.execute("INSERT INTO ai_hosted_workspace_enrollment VALUES(1,'u1','w')")
            with self.assertRaisesRegex(SystemExit, "use Settings in the web app"):
                self.run_import(str(config))
            self.assertEqual(self.ws.execute("SELECT * FROM tasks"), [])
            self.assertEqual(self.ws.execute("SELECT * FROM settings"), [])

    def test_enrollment_racing_admin_settings_write_refuses_config(self):
        config = self.tmp / "import.yaml"
        config.write_text("money:\n  currency: BDT\n", encoding="utf-8")
        txn = self.ws.transaction

        def enroll_at_config(stmts, *args, **kwargs):
            if any("INSERT INTO settings(" in sql for sql, _ in stmts):
                self.ws.execute("INSERT INTO ai_hosted_workspace_enrollment VALUES(1,'u1','w')")
            return txn(stmts, *args, **kwargs)

        with mock.patch.object(self.ws, "transaction", side_effect=enroll_at_config):
            with self.assertRaisesRegex(SystemExit, "use Settings in the web app"):
                self.run_import(str(config))
        self.assertEqual(self.ws.execute("SELECT * FROM settings"), [])

    def test_import_stops_without_writing_when_unrelated_task_id_clashes(self):
        add_task(self.ws, "T-001", "Unrelated hosted task", planned_date="2026-12-12")
        with self.assertRaises(SystemExit) as ctx:
            self.run_import()
        self.assertIn("T-001", str(ctx.exception))
        row = self.ws.execute("SELECT title, planned_date FROM tasks WHERE id = 'T-001'")[0]
        self.assertEqual((row["title"], row["planned_date"]), ("Unrelated hosted task", "2026-12-12"))

    def test_rerunning_the_same_import_still_passes(self):
        self.run_import()
        self.ws.execute("UPDATE tasks SET planned_date = '2026-12-15' WHERE id = 'T-001'")
        self.run_import()
        row = self.ws.execute("SELECT title, planned_date FROM tasks WHERE id = 'T-001'")[0]
        self.assertEqual((row["title"], row["planned_date"]), ("Imported task", "2026-12-15"))


class ManualProcessing(unittest.TestCase):
    """jobs.manual: the by-hand path for the AI backlog, against a fake workspace."""

    def setUp(self):
        from jobs import manual

        self.manual = manual
        self.tmp = Path(tempfile.mkdtemp())
        self.remote = workspace(self.tmp)
        add_task(self.remote, "T-001", "Review the plan")
        self.remote.execute(
            "INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, 'x')", (json.dumps(DEFAULTS),)
        )
        work = self.tmp / "manual"
        self.patches = [
            mock.patch.object(manual, "WORK", work),
            mock.patch.object(manual, "STATE", work / "state.json"),
            mock.patch.object(manual, "LOCAL", work / "local.db"),
            mock.patch.object(manual, "BASE", work / "base.db"),
            mock.patch.object(manual, "PROMPT", work / "prompt.txt"),
            mock.patch.object(manual, "Platform", lambda: mock.Mock(group_db=lambda url: self.remote)),
            mock.patch.object(manual, "control", lambda p: mock.Mock(execute=lambda *a: [{"db_url": "https://x"}])),
        ]
        for p in self.patches:
            p.start()
        self.addCleanup(mock.patch.stopall)

    def call(self, name: str, **kw: Any) -> str:
        out = io.StringIO()
        with redirect_stdout(out):
            getattr(self.manual, f"cmd_{name}")(mock.Mock(**kw))
        return out.getvalue()

    def test_pull_then_push_sends_local_changes_and_keeps_website_edits(self):
        self.assertIn("wait for the AI", self.call("pull", email="me@example.com", force=False))
        with closing(sqlite3.connect(self.manual.LOCAL)) as conn:
            conn.execute("UPDATE tasks SET notes = 'from the manual run' WHERE id = 'T-001'")
            conn.commit()
        self.remote.execute("UPDATE tasks SET planned_date = '2026-12-11', revision = 2 WHERE id = 'T-001'")
        self.assertIn("Pushed", self.call("push"))
        row = self.remote.execute("SELECT notes, planned_date FROM tasks WHERE id = 'T-001'")[0]
        self.assertEqual((row["notes"], row["planned_date"]), ("from the manual run", "2026-12-11"))

    def test_refuses_while_a_refresh_runs_and_will_not_overwrite_an_unpushed_copy(self):
        self.remote.execute("INSERT INTO runs(id, trigger, state, created_at) VALUES ('r', 'web', 'running', 'x')")
        with self.assertRaises(SystemExit):
            self.call("pull", email="me@example.com", force=False)
        self.remote.execute("UPDATE runs SET state = 'succeeded'")
        self.call("pull", email="me@example.com", force=False)
        with self.assertRaises(SystemExit):
            self.call("pull", email="me@example.com", force=False)

    def test_a_bad_reply_is_rejected_and_saves_nothing(self):
        self.call("pull", email="me@example.com", force=False)
        reply = self.tmp / "reply.json"
        reply.write_text('{"oops": true}', encoding="utf-8")
        with self.assertRaises(SystemExit):
            self.call("apply", file=str(reply), salvage=False)


class ProjectBindings(unittest.TestCase):
    """Per-project Chat spaces/groups, GitHub repos and multi-site Jira."""

    def test_build_config_compiles_project_repos_spaces_and_jira_targets(self):
        settings = validate({
            "user": {"name": "Jordan", "email": "jordan@example.com", "timezone": "Asia/Dhaka"},
            "chat": {**DEFAULTS["chat"], "include_group_chats": False},
            "projects": [
                {
                    "name": "Alpha",
                    "shorthand": "ALP",
                    "keywords": ["Billing", "React"],
                    "chat_spaces": ["Alpha", "Alpha Engineers"],
                    "github_repos": ["acme/alpha-backend", "acme/alpha-web"],
                    "jira_site": "https://alpha.atlassian.net",
                    "jira_project_keys": ["ALP"],
                },
                {
                    "name": "Beacon",
                    "shorthand": "BCN",
                    "chat_spaces": ["Beacon Team"],
                    "github_repos": ["acme-labs/beacon"],
                    "jira_site": "https://beacon.atlassian.net",
                    "jira_project_keys": ["BCN"],
                },
            ],
        })
        cfg = build_config(settings, "/tmp")
        self.assertEqual(
            cfg["github"]["repos"],
            [
                {"repo": "acme/alpha-backend", "project": "ALP"},
                {"repo": "acme/alpha-web", "project": "ALP"},
                {"repo": "acme-labs/beacon", "project": "BCN"},
            ],
        )
        self.assertEqual(
            cfg["chat"]["project_spaces"],
            {"ALP": ["Alpha", "Alpha Engineers"], "BCN": ["Beacon Team"]},
        )
        self.assertEqual(len(cfg["jira"]["targets"]), 2)
        self.assertEqual(cfg["jira"]["targets"][0]["base_url"], "https://alpha.atlassian.net")
        self.assertEqual(cfg["jira"]["targets"][1]["base_url"], "https://beacon.atlassian.net")

    def test_group_chat_allowlist_and_project_binding(self):
        from connectors.chat import resolve_chat_project, resolve_chat_role

        chat_cfg = {
            "include_dms": True,
            "include_group_chats": False,
            "channels": {"general": ["General"]},
            "project_spaces": {"ALP": ["Alpha", "Alpha Engineers"]},
        }
        # Bound GROUP_CHAT is read as work even when include_group_chats is False.
        self.assertEqual(resolve_chat_role(chat_cfg, space_type="GROUP_CHAT", display_name="Alpha Engineers"), "work")
        self.assertEqual(resolve_chat_project(chat_cfg, container_label="Alpha Engineers (GROUP_CHAT)"), "ALP")
        # Unlisted bot/social GROUP_CHAT is skipped.
        self.assertIsNone(resolve_chat_role(chat_cfg, space_type="GROUP_CHAT", display_name="Notify me about emails"))
        self.assertIsNone(resolve_chat_role(chat_cfg, space_type="GROUP_CHAT", display_name="Lunch Club"))

    def test_multi_site_jira_pins_each_token_to_its_own_origin(self):
        settings = validate({
            "projects": [
                {"name": "Alpha", "shorthand": "ALP", "jira_site": "https://alpha.atlassian.net", "jira_project_keys": ["ALP"]},
                {"name": "Beacon", "shorthand": "BCN", "jira_site": "https://beacon.atlassian.net", "jira_project_keys": ["BCN"]},
            ],
        })
        cfg = build_config(settings, "/tmp")
        env = {
            "GITHUB_TOKEN": "",
            "JIRA_API_TOKEN": "tok-alp",
            "JIRA_SITE": "https://alpha.atlassian.net",
            "JIRA_SITES_JSON": json.dumps({"https://beacon.atlassian.net": "tok-bcn"}),
        }
        import os

        job = refresh.Job(FakeHrana(Path(tempfile.mkdtemp()) / "r.db"), "run", 1, refresh.Log(False), Path("/tmp"))
        with mock.patch.dict(os.environ, env, clear=False):
            job.mark_unconfigured(cfg)
        self.assertTrue(cfg["jira"]["enabled"])
        self.assertEqual(
            [(t["base_url"], t["token"]) for t in cfg["jira"]["targets"]],
            [("https://alpha.atlassian.net", "tok-alp"), ("https://beacon.atlassian.net", "tok-bcn")],
        )

        # Remove beacon token: only alpha stays authorized, beacon never gets alpha's token.
        cfg2 = build_config(settings, "/tmp")
        job2 = refresh.Job(FakeHrana(Path(tempfile.mkdtemp()) / "r.db"), "run", 1, refresh.Log(False), Path("/tmp"))
        with mock.patch.dict(os.environ, {**env, "JIRA_SITES_JSON": ""}, clear=False):
            job2.mark_unconfigured(cfg2)
        self.assertTrue(cfg2["jira"]["enabled"])
        self.assertEqual([(t["base_url"], t["token"]) for t in cfg2["jira"]["targets"]], [("https://alpha.atlassian.net", "tok-alp")])

    def test_structured_project_matches_case_insensitive_key_and_repo_name(self):
        from core.structured import _project

        cfg = {"projects": [{"name": "Beacon", "shorthand": "BCN"}, {"name": "Alpha", "shorthand": "ALP"}]}
        self.assertEqual(_project("Bcn 99 settings page", cfg), "BCN")
        self.assertEqual(_project("Update layout", cfg, "acme-labs/beacon-frontend"), "BCN")

    def test_sync_calendar_handles_timed_all_day_and_recurring_doc_metadata(self):
        from connectors.calendar import sync_calendar
        from core import localtime
        from core.db import WorkspaceDB

        tmp = Path(tempfile.mkdtemp())
        db = WorkspaceDB(tmp / "cal.db")
        localtime.set_timezone("Asia/Dhaka")
        past1 = (datetime.now(timezone.utc) - timedelta(days=2)).strftime("%Y-%m-%dT09:00:00+06:00")
        past2 = (datetime.now(timezone.utc) - timedelta(hours=3)).strftime("%Y-%m-%dT09:00:00+06:00")
        future = (datetime.now(timezone.utc) + timedelta(days=2)).strftime("%Y-%m-%dT09:00:00+06:00")
        all_day = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        events = [
            {
                "id": "ev-allday",
                "summary": "Company Holiday",
                "status": "confirmed",
                "start": {"date": all_day},
                "end": {"date": all_day},
                "attachments": [{"fileId": "doc_allday_1234567890", "mimeType": "application/vnd.google-apps.document", "title": "Holiday Schedule"}],
            },
            {
                "id": "ev-old",
                "summary": "Alpha Standup",
                "status": "confirmed",
                "start": {"dateTime": past1},
                "end": {"dateTime": past1},
                "attachments": [{"fileId": "doc_shared_1234567890", "mimeType": "application/vnd.google-apps.document", "title": ""}],
            },
            {
                "id": "ev-recent",
                "summary": "Alpha Standup",
                "status": "confirmed",
                "start": {"dateTime": past2},
                "end": {"dateTime": past2},
                "attachments": [{"fileId": "doc_shared_1234567890", "mimeType": "application/vnd.google-apps.document", "title": "Notes by Gemini"}],
            },
            {
                "id": "ev-future",
                "summary": "Alpha Standup",
                "status": "confirmed",
                "start": {"dateTime": future},
                "end": {"dateTime": future},
                "attachments": [{"fileId": "doc_shared_1234567890", "mimeType": "application/vnd.google-apps.document", "title": "Notes by Gemini"}],
            },
        ]

        class FakeCalService:
            def events(self):
                return self

            def list(self, **_kwargs):
                return self

            def execute(self):
                return {"items": events}

        cfg = {
            "user": {"email": "jordan@example.com", "timezone": "Asia/Dhaka"},
            "calendar": {"enabled": True, "calendar_ids": ["primary"], "lookback_days": 3, "lookahead_days": 7},
            "drive_transcripts": {"enabled": True, "include_calendar_attachments": True},
        }
        stats, doc_meta = sync_calendar(FakeCalService(), db, cfg)
        self.assertEqual(stats["inserted"], 4)
        self.assertIn("doc_allday_1234567890", doc_meta)
        self.assertEqual(doc_meta["doc_shared_1234567890"]["doc_title"], "Notes by Gemini")
        self.assertEqual(doc_meta["doc_shared_1234567890"]["event_start"], past2)
        self.assertNotIn("_start_utc", doc_meta["doc_shared_1234567890"])

    def test_snapshot_multi_checkpoint_preserves_remote_delete_and_remote_edit(self):
        tmp = Path(tempfile.mkdtemp())
        remote = FakeHrana(tmp / "remote.db")
        migrate.apply(remote, "workspace")
        now_iso = "2026-12-10T09:00:00Z"
        remote.execute(
            "INSERT INTO notes(id, type, title, first_seen, closed_at) VALUES ('F-001', 'announcement', 'Note A', ?, NULL)",
            [now_iso],
        )
        remote.execute(
            "INSERT INTO notes(id, type, title, first_seen, closed_at) VALUES ('F-002', 'announcement', 'Note B', ?, NULL)",
            [now_iso],
        )

        local_p, base_p = tmp / "local.db", tmp / "base.db"
        snapshot.download(remote, local_p)
        snapshot.copy(local_p, base_p)

        # Remote deletes F-001 and edits F-002 while local edits F-001 and deletes F-002.
        remote.execute("DELETE FROM notes WHERE id = 'F-001'")
        remote.execute("UPDATE notes SET closed_at = '2026-12-10T10:00:00Z' WHERE id = 'F-002'")

        with closing(sqlite3.connect(local_p)) as loc:
            loc.execute("UPDATE notes SET title = 'Local edited A' WHERE id = 'F-001'")
            loc.execute("DELETE FROM notes WHERE id = 'F-002'")
            loc.commit()

        # Checkpoint 1 keeps both remote decisions.
        snapshot.write_back(remote, base_p, local_p)
        # Checkpoint 2 (simulating chunk/review commit later in the same run) must NOT reverse them!
        snapshot.write_back(remote, base_p, local_p)

        rows = {r["id"]: r for r in remote.execute("SELECT id, title, closed_at FROM notes")}
        self.assertNotIn("F-001", rows)
        self.assertIn("F-002", rows)
        self.assertEqual(rows["F-002"]["closed_at"], "2026-12-10T10:00:00Z")

    def test_reset_tasks_preserves_personal_tasks_and_sequence(self):
        from core.db import WorkspaceDB

        tmp = Path(tempfile.mkdtemp())
        db = WorkspaceDB(tmp / "ws.db", tmp / "backups")
        with db.connect() as conn:
            conn.execute(
                "INSERT INTO tasks(id, title, scope, status, created_at, updated_at) "
                "VALUES ('T-001', 'Work item', 'work', 'open', '2026-12-10T09:00:00Z', '2026-12-10T09:00:00Z')"
            )
            conn.execute(
                "INSERT INTO tasks(id, title, scope, status, created_at, updated_at) "
                "VALUES ('T-012', 'Buy medicine', 'personal', 'open', '2026-12-10T09:00:00Z', '2026-12-10T09:00:00Z')"
            )
            conn.execute("INSERT OR REPLACE INTO sync_state(key, value) VALUES ('next_task_seq', '13')")

        db.reset_tasks_for_rebuild(resolve_chat_role=lambda _c, _t: "work")
        tasks = db.get_tasks()
        self.assertEqual([t["id"] for t in tasks], ["T-012"])
        self.assertEqual(tasks[0]["scope"], "personal")
        with db.connect() as conn:
            seq = conn.execute("SELECT value FROM sync_state WHERE key = 'next_task_seq'").fetchone()["value"]
        self.assertEqual(seq, "13")

    def test_ranking_due_day_handles_negative_utc_offsets_and_prompts_clean(self):
        from core import localtime, prompts, ranking

        localtime.set_timezone("Asia/Dhaka")
        # 22:00-05:00 on Dec 10 is 03:00Z on Dec 11 = 09:00+06:00 on Dec 11
        self.assertEqual(ranking.due_day("2026-12-10T22:00:00-05:00"), "2026-12-11")
        self.assertEqual(ranking.due_day("2026-12-10T20:00:00z"), "2026-12-11")
        self.assertEqual(ranking.due_day("2026-12-10T22:00"), "2026-12-10")
        self.assertNotIn("\u2014", prompts.BRIEFING_RULES)
        self.assertNotIn("\u2013", prompts.BRIEFING_RULES)

    def test_sync_structured_skips_noop_updates_and_preserves_revision(self):
        from core import structured
        from core.db import WorkspaceDB

        tmp = Path(tempfile.mkdtemp())
        db = WorkspaceDB(tmp / "ws.db", tmp / "backups")
        db.upsert_raw_item(
            source_type="jira",
            source_key="jira:PRJ-101",
            container="PRJ",
            item_timestamp="2026-12-10T09:00:00Z",
            payload={
                "key": "PRJ-101",
                "project": "PRJ",
                "summary": "Fix auth race",
                "status": "In Progress",
                "status_category": "In Progress",
                "priority": "High",
                "mine": True,
                "url": "https://example.atlassian.net/browse/PRJ-101",
                "updated": "2026-12-10T09:00:00Z",
            },
            modified_token="h1",
        )
        cfg = {"user": {"email": "jordan@example.com", "timezone": "UTC"}, "projects": [], "jira": {"enabled": True}}
        structured.sync_structured(db, cfg, {"jira"})
        with db.connect() as conn:
            conn.execute("UPDATE tasks SET updated_at = '2026-12-01T00:00:00Z' WHERE source_id = 'jira:PRJ-101'")
            before = dict(conn.execute("SELECT * FROM tasks WHERE source_id = 'jira:PRJ-101'").fetchone())
        # Running sync_structured again with unchanged data must NOT rewrite updated_at.
        structured.sync_structured(db, cfg, {"jira"})
        with db.connect() as conn:
            after = dict(conn.execute("SELECT * FROM tasks WHERE source_id = 'jira:PRJ-101'").fetchone())
        self.assertEqual(after["updated_at"], before["updated_at"])
