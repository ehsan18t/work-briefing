"""Google collection through the real CLI/hosted entrypoints, with local provider transports."""
from __future__ import annotations

import io
import json
import re
import socket
import ssl
import tempfile
import unittest
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock, patch
from urllib.error import URLError

import yaml
from google.auth.exceptions import RefreshError, TransportError
from googleapiclient.errors import HttpError
from httplib2 import ServerNotFoundError
from requests.exceptions import ConnectionError as RequestsConnectionError
from urllib3.exceptions import ReadTimeoutError

import app
from connectors.drive import DOC_MIME
from connectors.rate_limit import GoogleReadIncomplete, execute_with_retry
from jobs import refresh
from jobs.settings import build_config, validate
from test_hosted import workspace


START = datetime(2026, 11, 10, 15, tzinfo=timezone.utc)


def z(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def http(code, message, reason=None, status=None):
    error = {"message": message}
    if status:
        error["status"] = status
    if reason:
        error["errors"] = [{"reason": reason}]
    return HttpError(NS(status=code, reason="Request failed"), json.dumps({"error": error}).encode())


class Clock(datetime):
    instant = START

    @classmethod
    def now(cls, tz=None):
        return cls.instant.astimezone(tz)


def rpc(fn):
    return lambda **kwargs: NS(execute=lambda: fn(**kwargs))


class Google:
    """Only discover the attachment via Calendar; honor the actual request time bounds."""
    def __init__(self, event_time, changed):
        self.event_time, self.changed = event_time, changed
        self.fail = set()
        self.calls = Counter()
        self.exports = Counter()
        self.cal_floors = []
        self.chat_floors = []

    def request(self, kind, key):
        self.calls[kind, key] += 1
        if (kind, key) in self.fail:
            raise http(403, "Request temporarily unavailable", "userRateLimitExceeded")
        if key == "denied":
            # The authoritative reason is insufficient permission, not wording about quotas.
            raise http(403, "Not shared; ask the owner about quota exceeded notices", "insufficientPermissions")

    def events(self, timeMin, **_):
        self.cal_floors.append(datetime.fromisoformat(timeMin))
        self.request("calendar", "list")
        if self.event_time < self.cal_floors[-1]:
            return {}
        return {"items": [{"id": "meeting", "summary": "Working session", "start": {"dateTime": z(self.event_time)},
                            "attachments": [{"fileId": "attachment", "mimeType": DOC_MIME}]}]}

    def spaces(self, **_):
        return {"spaces": [{"name": "spaces/" + s, "spaceType": "DIRECT_MESSAGE"}
                           for s in ("ready", "late", "denied")]}

    def messages(self, parent, filter, pageToken=None, **_):
        key = parent.split("/")[1]
        self.request("chat", key)
        floor = datetime.fromisoformat(re.search(r'createTime > "([^"]+)"', filter)[1])
        self.chat_floors.append(floor)
        if self.changed <= floor:
            return {}
        return {"messages": [{"name": parent + "/messages/1", "text": key + " update", "createTime": z(self.changed)}]}

    def file_meta(self, key):
        return {"id": key, "name": key, "modifiedTime": z(self.changed), "mimeType": DOC_MIME, "trashed": False}

    def files(self, q, **_):
        floor = re.search(r"modifiedTime >= '([^']+)'", q)[1]
        return {"files": [self.file_meta(key) for key in ("folder-doc", "tabbed", "denied")]
                if z(self.changed) >= floor else []}

    def get(self, fileId, **_):
        self.request("meta", fileId)
        return self.file_meta(fileId)

    def docs(self, documentId, **_):
        self.request("docs", documentId)
        if documentId != "tabbed":
            return {}
        def tab(title):
            return {"tabProperties": {"title": title}, "documentTab": {"body": {"content": [
                {"paragraph": {"elements": [{"textRun": {"content": title + " authoritative text " * 12}}]}}
            ]}}}
        return {"tabs": [tab("Notes"), tab("Transcript")]}

    def export(self, fileId, **_):
        self.request("export", fileId)
        self.exports[fileId] += 1
        return (fileId + " exported text " * 12).encode()

    def build(self, _, name, version):
        if name == "calendar":
            return NS(events=lambda: NS(list=rpc(self.events)))
        if name == "chat":
            return NS(spaces=lambda: NS(list=rpc(self.spaces), messages=lambda: NS(list=rpc(self.messages))))
        if name == "gmail":
            return NS(users=lambda: NS(messages=lambda: NS(list=rpc(lambda **_: {}))))
        if name == "drive":
            return NS(files=lambda: NS(list=rpc(self.files), get=rpc(self.get), export=rpc(self.export)))
        if name == "docs":
            return NS(documents=lambda: NS(get=rpc(self.docs)))
        raise AssertionError(name)


class GoogleRecovery(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.settings = validate({
            "user": {"timezone": "UTC", "email": "demo@example.com"},
            "calendar": {"enabled": True, "lookback_days": 3},
            "gmail": {"enabled": True}, "chat": {"enabled": True},
            "drive_transcripts": {"enabled": True, "folder_ids": ["meeting-folder"], "title_keywords": []},
            "github": {"enabled": False}, "jira": {"enabled": False},
        })
        self.config = build_config(self.settings, self.root)
        self.config_file = self.root / "config.yaml"
        self.db = app.get_db(self.config)
        Clock.instant = START
        for module in ("app", "connectors.chat", "connectors.calendar", "connectors.drive", "connectors.gmail", "jobs.refresh"):
            self.enterContext(patch(module + ".datetime", Clock))
        self.enterContext(patch("connectors.auth.get_credentials", return_value=object()))
        self.enterContext(patch("connectors.rate_limit.time.sleep"))
        self.enterContext(patch("socket.socket.connect", side_effect=AssertionError("external socket")))
        self.enterContext(patch("socket.getaddrinfo", side_effect=AssertionError("external DNS")))
        self.enterContext(redirect_stdout(io.StringIO()))
        self.enterContext(redirect_stderr(io.StringIO()))

    def provider(self, *, event_age, change_age):
        g = Google(START - event_age, START - change_age)
        self.enterContext(patch("connectors.auth.build_service", g.build))
        return g

    def cli(self, *args):
        self.config_file.write_text(yaml.safe_dump(self.config), encoding="utf-8")
        with patch("sys.argv", ["app.py", "--config", str(self.config_file), *args]):
            app.main()

    def seed(self):
        for source in ("drive", "chat"):
            self.db.set_sync_value("last_sync_" + source, (START - timedelta(hours=3)).isoformat())
        self.db.upsert_transcript("attachment", "attachment", z(START - timedelta(days=8)), "known old body")

    def test_cli_recovers_after_calendar_and_chat_quota_outlast_overlap(self):
        self.seed()
        g = self.provider(event_age=timedelta(days=3, minutes=-5), change_age=timedelta(hours=2))
        g.fail = {("calendar", "list"), ("chat", "late")}
        self.cli("page")
        for source in ("drive", "chat"):
            self.assertEqual(self.db.get_sync_value("last_sync_" + source), (START - timedelta(hours=3)).isoformat())
            self.assertTrue(self.db.get_sync_value("source_error:" + source))
        self.assertIn("quota", self.db.get_sync_value("source_error:calendar"))
        self.assertTrue(self.db.get_sync_value("source_ok:gmail"))
        self.assertEqual(g.exports["folder-doc"], 1)
        self.assertEqual(g.calls["chat", "denied"], 1)
        self.assertEqual(g.calls["chat", "late"], 6)
        self.assertEqual(self.db.get_transcript_modified_time("attachment"), z(START - timedelta(days=8)))

        g.fail.clear()
        Clock.instant += timedelta(hours=4)
        self.cli("page")
        self.assertLessEqual(g.cal_floors[-1], g.event_time)
        for source in ("calendar", "drive", "chat"):
            self.assertFalse(self.db.get_sync_value("source_error:" + source))
            self.assertFalse(self.db.get_sync_value("pending_google:" + source))
        for source in ("drive", "chat"):
            self.assertEqual(self.db.get_sync_value("last_sync_" + source), Clock.instant.isoformat())
        self.assertEqual(self.db.get_transcript_modified_time("attachment"), z(g.changed))
        self.assertEqual(self.db.get_existing_source_keys("chat"),
                         {"chat:spaces/ready/messages/1", "chat:spaces/late/messages/1"})
        self.cli("page")
        self.assertEqual((g.exports["attachment"], g.exports["folder-doc"]), (1, 1))

    def hosted(self):
        remote = workspace(self.root)
        self.addCleanup(remote.conn.close)
        remote.execute("INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, 'x')",
                       (json.dumps(self.settings),))
        remote.execute("UPDATE google_connection SET status='connected', email='demo@example.com', generation=1")
        self.enterContext(patch.object(refresh, "Hrana", return_value=remote))
        self.enterContext(patch("jobs.broker.fetch_ai_routes", return_value=None))

        def run(n):
            run_id = f"00000000-0000-4000-8000-{n:012d}"
            remote.execute("INSERT INTO runs(id, trigger, state, created_at) VALUES (?, 'web', 'dispatched', 'x')", (run_id,))
            with patch.dict("os.environ", {"TURSO_DATABASE_URL": "https://fixture.invalid", "TURSO_AUTH_TOKEN": "fixture",
                                           "BRIEFING_RUN_ID": run_id, "BRIEFING_API_URL": "https://fixture.invalid",
                                           "BRIEFING_JOB_KEY": "fixture"}, clear=True):
                self.assertEqual(refresh.main([]), 0)
            row = remote.execute("SELECT backfill_days,sources_json FROM runs WHERE id=?", (run_id,))[0]
            return row["backfill_days"], {k: v["state"] for k, v in json.loads(row["sources_json"]).items()}

        return remote, run

    def test_hosted_first_backfill_retries_only_unfinished_sources_after_long_gap(self):
        remote, run = self.hosted()
        g = self.provider(event_age=timedelta(days=12), change_age=timedelta(days=10))
        g.fail = {("chat", "late"), ("meta", "attachment"), ("docs", "tabbed")}
        days, states = run(1)
        self.assertGreaterEqual(days, 12)
        self.assertEqual([states[s] for s in ("calendar", "gmail", "drive", "chat")], ["ok", "ok", "failed", "failed"])
        self.assertEqual(g.calls["meta", "attachment"], 6)
        self.assertEqual(g.calls["docs", "tabbed"], 6)
        self.assertEqual(g.exports["tabbed"], 0)  # A temporary Docs failure cannot save a degraded Drive export.
        self.assertEqual(remote.execute("SELECT file_id FROM transcripts"), [{"file_id": "folder-doc"}])

        Clock.instant += timedelta(days=8)
        g.fail.clear()
        days, states = run(2)
        self.assertEqual(days, 0)  # The runner does not grant another initial backfill.
        self.assertEqual([states[s] for s in ("calendar", "gmail", "drive", "chat")], ["ok"] * 4)
        run(3)
        self.assertEqual(g.exports["attachment"], 1)
        self.assertEqual(g.exports["folder-doc"], 1)
        self.assertEqual(g.exports["tabbed"], 0)
        rows = remote.execute("SELECT file_id, raw_markdown FROM transcripts ORDER BY file_id")
        self.assertEqual([r["file_id"] for r in rows], ["attachment", "folder-doc", "tabbed"])
        self.assertIn("# TAB: Transcript", rows[-1]["raw_markdown"])
        self.assertEqual(remote.execute("SELECT COUNT(*) AS n FROM raw_items WHERE source_type='chat'"), [{"n": 2}])

    def test_old_worker_switch_cannot_replay_another_accounts_failed_window(self):
        # Simulate the pre-change Worker: it clears the ordinary positions but does not
        # know about the new pending keys. A same-account reconnect keeps the floor.
        remote, run = self.hosted()
        g = self.provider(event_age=timedelta(days=12), change_age=timedelta(days=10))
        g.fail.add(("meta", "attachment"))
        run(1)
        first = g.cal_floors[-1]
        Clock.instant += timedelta(days=4)
        remote.execute("UPDATE google_connection SET generation=2")
        run(2)
        self.assertEqual(g.cal_floors[-1], first)
        remote.execute("UPDATE google_connection SET generation=3, email='other@example.com'")
        remote.execute("DELETE FROM sync_state WHERE key LIKE 'last_sync_%' OR key LIKE 'initial_backfill:%'")
        # An explicit new-account 2-day initial window must not be widened to the old 30 days.
        self.settings["collector"]["initial_backfill_days"] = 2
        remote.execute("UPDATE settings SET data_json=?", (json.dumps(self.settings),))
        g.fail.clear()
        days, states = run(3)
        self.assertEqual(days, 2)
        self.assertEqual(g.cal_floors[-1], Clock.instant - timedelta(days=2))
        self.assertEqual(states["drive"], "ok")
        self.assertEqual(g.exports["attachment"], 0)

    def test_cli_explicit_older_backfill_survives_newer_success_cursor(self):
        self.seed()
        g = self.provider(event_age=timedelta(days=12), change_age=timedelta(days=10))
        g.fail.add(("export", "attachment"))
        self.cli("backfill", "--days", "20")
        self.assertEqual(self.db.get_sync_value("last_sync_drive"), (START - timedelta(hours=3)).isoformat())
        Clock.instant += timedelta(days=5)
        g.fail.clear()
        self.cli("page")
        self.assertEqual(self.db.get_transcript_modified_time("attachment"), z(g.changed))
        self.assertEqual(g.exports["attachment"], 1)
        self.assertEqual(len(self.db.get_existing_source_keys("chat")), 2)

    def test_calendar_is_not_a_dependency_when_off_or_attachments_excluded(self):
        g = self.provider(event_age=timedelta(hours=4), change_age=timedelta(hours=2))
        g.fail.add(("calendar", "list"))
        for calendar, attachments in ((False, True), (True, False)):
            with self.subTest(calendar=calendar, attachments=attachments):
                self.config["calendar"]["enabled"] = calendar
                self.config["drive_transcripts"]["include_calendar_attachments"] = attachments
                self.cli("page")
                self.assertEqual(self.db.get_sync_value("last_sync_drive"), Clock.instant.isoformat())
                self.assertFalse(self.db.get_sync_value("source_error:drive"))
                Clock.instant += timedelta(hours=1)


class GoogleRetry(unittest.TestCase):
    def setUp(self):
        self.enterContext(redirect_stdout(io.StringIO()))

    def test_only_known_transient_transport_causes_retry_and_pace(self):
        def dns(errno):
            try:
                raise socket.gaierror(errno, "lookup failed")
            except socket.gaierror:
                try:
                    raise ServerNotFoundError("httplib2 failed to resolve the server")
                except ServerNotFoundError as exc:
                    return TransportError(exc)

        read_timeout = TransportError(RequestsConnectionError(ReadTimeoutError(None, "/fixture", "timed out")))
        for transient in (dns(socket.EAI_AGAIN), URLError(TimeoutError()), TransportError(ConnectionResetError()), read_timeout):
            request, pace = Mock(side_effect=[transient, "success"]), Mock()
            with patch("connectors.rate_limit.time.sleep") as sleep:
                self.assertEqual(execute_with_retry(request, pacer=pace, cost=7, max_retries=1), "success")
                self.assertEqual([c.args for c in pace.acquire.call_args_list], [(7,), (7,)])
                sleep.assert_called_once()
        for permanent in (dns(socket.EAI_NONAME), URLError(ssl.SSLCertVerificationError()),
                          TransportError("bad transport configuration"), RefreshError("credentials rejected"),
                          ValueError("invalid request"), http(403, "Quota exceeded", "insufficientPermissions"),
                          http(404, "not found")):
            request = Mock(side_effect=permanent)
            with patch("connectors.rate_limit.time.sleep") as sleep:
                with self.assertRaises(type(permanent)) as caught:
                    execute_with_retry(request, max_retries=2)
                self.assertIs(caught.exception, permanent)
                self.assertEqual(request.call_count, 1)
                sleep.assert_not_called()

    def test_exhaustion_retains_original_error_without_exposing_403_as_reconnect(self):
        for exc in (TransportError(TimeoutError()), http(403, "Rate limited", "rateLimitExceeded"),
                    http(403, "Quota exceeded"), http(403, "User Rate Limit Exceeded"),
                    http(403, "Limit reached", "servicePolicy", "RESOURCE_EXHAUSTED"),
                    http(429, "rate limited"), http(503, "unavailable")):
            request = Mock(side_effect=exc)
            with patch("connectors.rate_limit.time.sleep") as sleep:
                with self.assertRaises(GoogleReadIncomplete) as caught:
                    execute_with_retry(request, max_retries=2)
                self.assertIs(caught.exception.__cause__, exc)
                self.assertNotIn("403", str(caught.exception))
                self.assertEqual((request.call_count, sleep.call_count), (3, 2))
