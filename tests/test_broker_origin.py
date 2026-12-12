"""Offline checks for the hosted Google broker's site setting."""
import json
import unittest
from unittest.mock import patch

from jobs.broker import Broker, BrokerError, fetch_token


class BrokerOriginTests(unittest.TestCase):
    @patch("jobs.broker.urllib.request.urlopen")
    @patch("jobs.broker.urllib.request.Request")
    def test_invalid_setting_fails_before_request_construction(self, request, open_url):
        for setting in (
            "", "http://site.example", "site.example", "https://", "https://:443",
            "https://site.example/path", "https://site.example//", "https://site.example?",
            "https://site.example#fragment", "https://name@site.example", "https://site.example:",
            "https://site.example:0", "https://site.example:65536", "https://site.example:port",
            "https://site..example", "https://-site.example", "https://site example",
            "https://site.example\n", "https://[invalid]", "https://300.0.0.1",
            "https://[192.0.2.1]",
        ):
            with self.subTest(setting=setting), self.assertRaises(BrokerError) as caught:
                fetch_token(setting, "dummy")
            self.assertEqual(
                str(caught.exception),
                "Set BRIEFING_API_URL to the HTTPS site origin, e.g. https://briefing.example",
            )
        request.assert_not_called()
        open_url.assert_not_called()

    @patch("jobs.broker.urllib.request.urlopen")
    def test_site_and_optional_port(self, open_url):
        open_url.return_value.__enter__.return_value.read.return_value = b'{"generation": 2}'
        for site in ("https://site.example", "https://site.example:8443/", "https://[::1]:443/"):
            with self.subTest(site=site):
                self.assertEqual(fetch_token(site, "dummy"), {"generation": 2})
                req = open_url.call_args.args[0]
                self.assertEqual(req.full_url, site.rstrip("/") + "/api/job/google-token")
                self.assertEqual(req.get_method(), "POST")
                self.assertEqual(req.get_header("Authorization"), "Bearer dummy")
                self.assertEqual(open_url.call_args.kwargs, {"timeout": 30})

    @patch("jobs.broker.urllib.request.urlopen")
    @patch("jobs.broker.Credentials")
    def test_refresh_keeps_initial_generation(self, credentials, open_url):
        open_url.return_value.__enter__.return_value.read.side_effect = [
            json.dumps({"generation": gen, "access_token": "dummy", "expires_at": 2000000000})
            for gen in (2, 3)
        ]
        broker = Broker("https://site.example/", "dummy")
        broker.credentials()
        refresh = credentials.call_args.kwargs["refresh_handler"]
        self.assertEqual(refresh(None)[0], "dummy")
        with self.assertRaisesRegex(BrokerError, "reconnected"):
            refresh(None)
        self.assertEqual(broker.generation, 2)
