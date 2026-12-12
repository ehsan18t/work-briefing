"""Local request accounting with synthetic transports and a disposable daily ledger."""
import io
import socket
import ssl
import sys
from dataclasses import replace
from http.client import InvalidURL
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.error import URLError

import app
from core.llm import LLMClient
from core.models import DailyCounter, DailyLimitReached, load_profile
from test_briefing import Base


class LocalAllowanceTests(Base):
    def setUp(self):
        super().setUp()
        self.enterContext(patch("core.llm.load_dotenv", None))
        self.enterContext(patch("core.llm.time.sleep"))
        self.enterContext(patch("builtins.print"))
        self.open = self.enterContext(patch("core.llm.urllib.request.urlopen"))
        self.spec = replace(load_profile(self.config)["briefing"], base_url="https://model.invalid/v1")
        self.ledger = DailyCounter(self.root / "usage.json")
        self.client = LLMClient(self.spec, self.ledger, Mock())

    def generate(self, retries=0):
        return self.client.generate([("user", "hello")], step="briefing", max_retries=retries)

    def used(self):
        return DailyCounter(self.root / "usage.json").used(self.spec)

    @staticmethod
    def reply():
        return io.BytesIO(b'{"choices":[{"message":{"content":"ok"}}]}')

    def test_cli_preparation_and_initial_connection_failures_leave_allowance_intact(self):
        self.config["storage"]["transcripts_dir"] = str(self.root / "transcripts")
        self.chat(1, "Please send the latest report")
        args = SimpleNamespace(profile=None, no_sync=True, dry_run=False, skip_transcripts=True,
                               max_transcripts=None, from_date=None, to_date=None)
        self.config["llm"]["models"]["a"]["base_url"] = "missing-scheme"
        with self.assertRaisesRegex(RuntimeError, "unknown url type"):
            app.cmd_auto(args, self.config, self.db)
        self.open.assert_not_called()
        self.assertEqual(self.used(), 0)

        self.config["llm"]["models"]["a"]["base_url"] = self.spec.base_url
        for error in (socket.gaierror(socket.EAI_NONAME, "unknown"), ssl.SSLCertVerificationError(),
                      ConnectionRefusedError()):
            with self.subTest(error=error):
                self.open.side_effect = URLError(error)
                with self.assertRaises(RuntimeError):
                    app.cmd_auto(args, self.config, self.db)
                self.assertEqual(self.used(), 0)
        self.assertEqual(self.open.call_count, 6)  # refused connections use the retry budget

    def test_only_initial_invalid_http_endpoints_are_exempt(self):
        for url in ("https://model.invalid:bad", "http://localhost:65536", "https:///v1"):
            with self.subTest(url=url):
                self.client.spec = replace(self.spec, base_url=url)
                with self.assertRaises(RuntimeError):
                    self.generate(retries=1)
                self.open.assert_not_called()
                self.assertEqual(self.used(), 0)

        def invalid_redirect(request, **kwargs):
            request.redirect_dict = {"https://next.invalid:bad": 1}
            raise InvalidURL("nonnumeric port")

        self.client.spec = replace(self.spec, base_url="http://[::1]:8080/v1")
        self.open.side_effect = invalid_redirect
        with self.assertRaisesRegex(RuntimeError, "nonnumeric port"):
            self.generate()
        self.open.assert_called_once()
        self.assertEqual(self.used(), 1)

    def test_mixed_retries_count_uncertainty_and_success_but_not_initial_dns(self):
        self.open.side_effect = [URLError(URLError(socket.gaierror(socket.EAI_AGAIN, "temporary"))),
                                 URLError(TimeoutError()), self.reply()]
        self.assertEqual(self.generate(retries=2).text, "ok")
        self.assertEqual(self.used(), 2)
        self.assertEqual(self.client.pacer.acquire.call_count, 3)
        self.open.side_effect = [URLError(ConnectionResetError()), self.reply()]
        with self.assertRaises(DailyLimitReached):
            self.generate(retries=1)
        self.assertEqual(self.used(), 3)
        self.assertEqual(self.open.call_count, 4)

    def test_redirect_read_and_unclassified_errors_are_not_pre_send(self):
        def redirected(request, **kwargs):
            request.redirect_dict = {"https://next.invalid": 1}
            raise URLError(ConnectionRefusedError())

        self.open.side_effect = redirected
        with self.assertRaises(RuntimeError):
            self.generate()
        self.assertEqual(self.used(), 1)
        self.open.side_effect = [io.BytesIO(b"malformed"), URLError("connection refused")]
        for expected in (2, 3):
            with self.assertRaises(RuntimeError):
                self.generate()
            self.assertEqual(self.used(), expected)

    def test_connection_error_after_the_response_starts_counts(self):
        class InterruptedBody(io.BytesIO):
            def read(self):
                raise ConnectionRefusedError()

        self.open.return_value = InterruptedBody()
        with self.assertRaises(RuntimeError):
            self.generate()
        self.assertEqual(self.used(), 1)

    def test_gemini_local_type_error_is_distinct_from_sdk_failure(self):
        types = Mock()
        self.client.spec = replace(self.spec, provider="gemini")
        self.client._genai = Mock()
        generate = self.client._genai.models.generate_content
        with patch.dict(sys.modules, {"google.genai": SimpleNamespace(types=types)}):
            types.GenerateContentConfig.side_effect = ValueError("bad settings")
            with self.assertRaisesRegex(RuntimeError, "bad settings"):
                self.generate()
            generate.assert_not_called()
            self.assertEqual(self.used(), 0)
            types.GenerateContentConfig.side_effect = None
            generate.side_effect = TimeoutError()
            with self.assertRaises(RuntimeError):
                self.generate()
            self.assertEqual(self.used(), 1)
