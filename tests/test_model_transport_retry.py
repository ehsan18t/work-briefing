"""Exercise the compatible client with a synthetic urllib provider."""
import io
import json
import socket
import ssl
import unittest
from unittest.mock import Mock, call, patch
from urllib.error import HTTPError, URLError

from core.llm import LLMClient
from core.models import ModelSpec


class CompatibleTransportTests(unittest.TestCase):
    def setUp(self):
        spec = ModelSpec("fixture", "openai_compat", "", "https://model.invalid/v1",
                         "small", {}, 60, 100000, 100, 1000, 1000)
        self.pacer = Mock()
        with patch("core.llm.load_dotenv", None):
            self.client = LLMClient(spec, Mock(**{"left.return_value": 100}), self.pacer)
        self.open = self.enterContext(patch("core.llm.urllib.request.urlopen"))
        self.sleep = self.enterContext(patch("core.llm.time.sleep"))
        self.enterContext(patch("core.llm.random.uniform", return_value=1))
        self.enterContext(patch("builtins.print"))

    @staticmethod
    def reply():
        return io.BytesIO(b'{"choices":[{"message":{"content":"ok"}}],"usage":{"total_tokens":9}}')

    def generate(self, **kw):
        return self.client.generate([("user", "brief")], step="briefing", **kw)

    def test_wrapped_temporary_failures_retry_the_same_request(self):
        chained = URLError("request failed")
        chained.__cause__ = ConnectionResetError()
        for failure in (URLError(TimeoutError()), URLError(URLError(BrokenPipeError())),
                        URLError(socket.gaierror(socket.EAI_AGAIN, "temporary")), chained):
            with self.subTest(failure=failure):
                self.open.reset_mock()
                self.sleep.reset_mock()
                self.pacer.reset_mock()
                self.open.side_effect = [failure, self.reply()]
                self.assertEqual(self.generate().text, "ok")
                self.assertEqual(self.open.call_count, 2)
                self.assertEqual(self.pacer.acquire.call_count, 2)
                self.pacer.record_actual.assert_called_once_with(9)
                self.sleep.assert_called_once_with(9)
                first, second = (c.args[0] for c in self.open.call_args_list)
                self.assertEqual(first.full_url, "https://model.invalid/v1/chat/completions")
                self.assertEqual(first.data, second.data)
                self.assertEqual(json.loads(first.data)["model"], "small")

    def test_unknown_or_permanent_failures_do_not_retry(self):
        incidental = URLError("invalid configuration")
        incidental.__context__ = TimeoutError()
        for failure in (URLError("timed out"), URLError(PermissionError()),
                        URLError(ssl.SSLCertVerificationError("untrusted")),
                        URLError(socket.gaierror(socket.EAI_NONAME, "unknown")),
                        URLError(ValueError("bad URL")), incidental,
                        HTTPError("https://model.invalid", 403, "denied", {}, io.BytesIO(b"denied"))):
            with self.subTest(failure=failure):
                self.open.reset_mock()
                self.open.side_effect = [failure, self.reply()]
                with self.assertRaises(RuntimeError):
                    self.generate()
                self.open.assert_called_once()
                self.sleep.assert_not_called()

    def test_network_and_http_failures_share_the_retry_budget(self):
        last = URLError(ConnectionResetError())
        self.open.side_effect = [
            URLError(TimeoutError()),
            HTTPError("https://model.invalid", 503, "busy", {}, io.BytesIO(b"busy")),
            last, self.reply(),
        ]
        with self.assertRaises(RuntimeError) as error:
            self.generate(max_retries=2)
        self.assertIs(error.exception.__cause__, last)
        self.assertEqual(self.open.call_count, 3)
        self.assertEqual(self.sleep.call_args_list, [call(9), call(17)])
        self.pacer.record_actual.assert_not_called()
