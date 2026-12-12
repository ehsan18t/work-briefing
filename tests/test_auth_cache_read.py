"""Local CLI cache recovery using synthetic files and no OAuth transport."""
from __future__ import annotations

import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from connectors.auth import Credentials, get_credentials


class AuthCacheReadTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cache = root / "cache.json"
        client = root / "client.json"
        client.write_text("{}", encoding="utf-8")
        self.scopes = ["example.read"]
        self.config = {"auth": {
            "token_file": str(self.cache), "credentials_file": str(client), "scopes": self.scopes,
        }}
        self.info = {
            "refresh_token": "dummy-refresh", "client_id": "dummy-client",
            "client_secret": "dummy-private", "token": "dummy-access",
            "expiry": "2099-01-01T00:00:00Z", "scopes": self.scopes,
        }
        self.flow = self.enterContext(patch("connectors.auth.InstalledAppFlow.from_client_secrets_file"))
        self.login = self.flow.return_value.run_local_server
        self.fresh = self.login.return_value
        self.fresh.to_json.return_value = '{"token":"replacement"}'
        self.refresh = self.enterContext(patch.object(Credentials, "refresh", autospec=True))
        self.enterContext(patch("connectors.auth.Request"))
        self.output = self.enterContext(redirect_stdout(io.StringIO()))

    def test_damaged_cache_starts_fresh_login_without_printing_contents(self):
        for data in (
            b'{"token":"dummy-private"', b"\xff", b'["dummy-private"]',
            b'{"client_secret":"dummy-private"}',
            json.dumps(dict(self.info, expiry="dummy-private")).encode(),
            json.dumps(dict(self.info, scopes=[{}])).encode(),
        ):
            with self.subTest(data=data):
                self.cache.write_bytes(data)
                self.flow.reset_mock()
                self.assertIs(get_credentials(self.config), self.fresh)
                self.flow.assert_called_once_with(self.config["auth"]["credentials_file"], self.scopes)
                self.login.assert_called_once_with(port=0)
                self.assertEqual(self.cache.read_text(), self.fresh.to_json.return_value)
        self.assertIn("fresh login", self.output.getvalue())
        self.assertNotIn("dummy", self.output.getvalue())
        self.refresh.assert_not_called()

    def test_cancelled_login_preserves_damaged_cache(self):
        self.cache.write_bytes(b"{")
        self.login.side_effect = KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt):
            get_credentials(self.config)
        self.assertEqual(self.cache.read_bytes(), b"{")

    def test_io_failure_stops_before_login_or_write(self):
        self.cache.write_bytes(b"original")
        with patch.object(Credentials, "from_authorized_user_file", side_effect=PermissionError("dummy")):
            with self.assertRaisesRegex(OSError, "permissions") as error:
                get_credentials(self.config)
        self.assertNotIn("dummy", str(error.exception) + self.output.getvalue())
        self.flow.assert_not_called()
        self.assertEqual(self.cache.read_bytes(), b"original")

    def test_first_run_and_scope_change_use_login(self):
        self.assertIs(get_credentials(self.config), self.fresh)
        self.cache.write_text(json.dumps(dict(self.info, scopes=["other"])))
        self.assertIs(get_credentials(self.config), self.fresh)
        self.assertEqual(self.login.call_count, 2)
        self.refresh.assert_not_called()

    def test_valid_cache_then_normal_refresh(self):
        data = json.dumps(self.info)
        self.cache.write_text(data)
        self.assertEqual(get_credentials(self.config).token, self.info["token"])
        self.assertEqual(self.cache.read_text(), data)
        self.refresh.assert_not_called()
        self.cache.write_text(json.dumps(dict(self.info, expiry="2001-01-01T00:00:00Z")))
        get_credentials(self.config)
        self.refresh.assert_called_once()
        self.flow.assert_not_called()

    def test_broker_bypasses_local_files(self):
        broker = Mock()
        self.assertIs(get_credentials({"auth": {"broker": broker}}), broker.return_value)
        self.flow.assert_not_called()
