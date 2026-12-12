"""Synthetic GitHub/Jira reads, including pagination and mixed retry budgets."""
import io
import json
import os
import socket
import ssl
import unittest
from http.client import IncompleteRead
from unittest.mock import Mock, call, patch
from urllib.error import HTTPError, URLError

from connectors import github, jira


def reply(data):
    return io.BytesIO(json.dumps(data).encode())


def http(status, text="busy"):
    return HTTPError("https://service.invalid", status, "error", {}, io.BytesIO(text.encode()))


class ConnectorTransportTests(unittest.TestCase):
    def setUp(self):
        self.gh = self.enterContext(patch("urllib.request.urlopen"))
        self.jr = self.enterContext(patch.object(jira.SAME_HOST, "open"))
        self.sleep = self.enterContext(patch("time.sleep"))
        self.enterContext(patch("random.uniform", return_value=1))
        self.enterContext(patch("builtins.print"))
        self.pacer = Mock()

    def reads(self):
        url = "https://service.invalid"
        yield self.gh, lambda: github._github_get(url, "fixture", self.pacer, max_retries=2)
        yield self.jr, lambda: jira._jira_request(url, "me", "fixture", None, self.pacer, max_retries=2)

    def test_temporary_failures_retry_only_the_same_read(self):
        chained = URLError("connection interrupted")
        chained.__cause__ = ConnectionResetError()
        for provider, read in self.reads():
            for error in (TimeoutError(), chained, URLError(URLError(ConnectionResetError())),
                          URLError(socket.gaierror(socket.EAI_AGAIN, "temporary"))):
                with self.subTest(provider=provider, error=error):
                    provider.reset_mock()
                    self.sleep.reset_mock()
                    self.pacer.reset_mock()
                    provider.side_effect = [error, reply({"ok": True})]
                    self.assertEqual(read(), {"ok": True})
                    self.assertEqual(self.pacer.acquire.call_args_list, [call(1), call(1)])
                    self.sleep.assert_called_once_with(6)
                    self.assertEqual([req.args[0].get_method() for req in provider.call_args_list], ["GET", "GET"])

    def test_permanent_or_unknown_failure_preserves_exception(self):
        incidental = URLError("bad configuration")
        incidental.__context__ = TimeoutError()
        cycle = URLError("cycle")
        cycle.__cause__ = cycle
        for provider, read in self.reads():
            for error in (incidental, cycle, URLError(ssl.SSLCertVerificationError("certificate")),
                          URLError(socket.gaierror(socket.EAI_NONAME, "unknown")), URLError("timed out"),
                          PermissionError(), ValueError("bad URL")):
                with self.subTest(provider=provider, error=error):
                    provider.reset_mock()
                    provider.side_effect = [error, reply({})]
                    with self.assertRaises(type(error)) as caught:
                        read()
                    self.assertIs(caught.exception, error)
                    provider.assert_called_once()
                    self.sleep.assert_not_called()

    def test_transport_and_http_share_one_budget(self):
        for provider, read in self.reads():
            self.sleep.reset_mock()
            self.pacer.reset_mock()
            last = URLError(TimeoutError())
            provider.side_effect = [http(503), ConnectionResetError(), last, reply({})]
            with self.assertRaises(URLError) as caught:
                read()
            self.assertIs(caught.exception, last)
            self.assertEqual(self.pacer.acquire.call_count, 3)
            self.assertEqual(self.sleep.call_args_list, [call(6), call(11)])

    def test_known_retryable_status_does_not_depend_on_an_intact_error_body(self):
        for provider, read in self.reads():
            for status, fault in ((503, IncompleteRead(b"busy")), (429, TimeoutError())):
                with self.subTest(provider=provider, status=status):
                    self.sleep.reset_mock()
                    stream = io.BytesIO()
                    stream.read = Mock(side_effect=fault)
                    provider.side_effect = [HTTPError("https://service.invalid", status, "busy", {}, stream), reply({})]
                    self.assertEqual(read(), {})
                    stream.read.assert_not_called()
                    self.assertTrue(stream.closed)
                    self.sleep.assert_called_once_with(6)

    def test_exhausted_http_status_keeps_final_diagnostic(self):
        for provider, read in self.reads():
            self.sleep.reset_mock()
            last = http(503, "last attempt")
            provider.side_effect = [TimeoutError(), http(429), last, reply({})]
            with self.assertRaisesRegex(RuntimeError, "HTTP 503.*last attempt") as caught:
                read()
            self.assertIs(caught.exception.__cause__, last)
            self.assertEqual(self.sleep.call_args_list, [call(6), call(11)])

    def test_only_github_retries_rate_limit_403(self):
        for provider, read in self.reads():
            provider.side_effect = [http(403, "rate limit exceeded"), reply({})]
            if provider is self.gh:
                self.assertEqual(read(), {})
                self.sleep.assert_called_once_with(6)
            else:
                with self.assertRaisesRegex(RuntimeError, "Jira HTTP 403"):
                    read()
                provider.assert_called_once()

    @patch.dict(os.environ, {"FIXTURE_GITHUB_TOKEN": "fixture"})
    @patch.object(github, "load_dotenv", None)
    @patch.object(github, "QuotaPacer")
    @patch.object(github.about, "save")
    def test_github_exhaustion_keeps_completed_page_but_marks_sync_incomplete(self, save, pacer):
        config = {"github": {"enabled": True, "token_env": "FIXTURE_GITHUB_TOKEN", "repos": ["org/repo"]}}
        db = Mock()
        db.get_existing_source_keys.return_value = set()
        db.get_raw_item_payload.return_value = None
        db.upsert_raw_item.return_value = "inserted"
        self.gh.side_effect = [reply([{"number": n} for n in range(1, 101)])] + [TimeoutError() for _ in range(5)]
        stats = github.sync_github(db, config)
        self.assertFalse(stats["complete"])
        self.assertEqual(stats["inserted"], 100)
        urls = [item.args[0].full_url for item in self.gh.call_args_list]
        self.assertEqual([url.split("&page=")[1] for url in urls], ["1"] + ["2"] * 5)

    @patch.object(jira, "QuotaPacer")
    @patch.object(jira.about, "unknown_tickets", return_value=[])
    @patch.object(jira.about, "save")
    def test_jira_interrupted_search_reuses_page_token_without_storing_duplicates(self, save, unknown, pacer):
        db = Mock()
        db.upsert_raw_item.return_value = "inserted"
        interrupted = io.BytesIO()
        interrupted.read = Mock(side_effect=IncompleteRead(b'{"issues":'))
        self.jr.side_effect = [
            reply({"accountId": "me"}), reply({"issues": [{"key": "A-1"}], "nextPageToken": "second"}),
            interrupted, reply({"issues": [{"key": "A-2"}], "isLast": True}),
        ]
        stats = jira._sync_jira_target(db, base_url="https://site.invalid", email="me", api_token="fixture",
                                       proj_keys=["A"], lookback_days=1, identities=Mock(), scoped=False)
        self.assertTrue(stats["complete"])
        self.assertEqual([item.kwargs["source_key"] for item in db.upsert_raw_item.call_args_list],
                         ["jira:A-1", "jira:A-2"])
        first, retry = [item.args[0] for item in self.jr.call_args_list[-2:]]
        self.assertEqual(first.get_method(), "POST")
        self.assertEqual(first.data, retry.data)
        self.assertEqual(json.loads(retry.data)["nextPageToken"], "second")
        self.assertTrue(interrupted.closed)
