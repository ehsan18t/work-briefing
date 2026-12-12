"""Forwarded text must survive full Gmail ingestion without retaining ordinary reply history."""
import base64
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import yaml

import app
from jobs.settings import build_config, validate


class GmailForwards(unittest.TestCase):
    def test_cli_exports_cover_and_forwarded_request_but_trims_ordinary_replies(self):
        cover = "Please see the revised collection plan."
        request = "Bring the samples to the workshop."
        html = (
            f"<html><head><title>Collection</title></head><body><p>{cover}</p>"
            f'<div class="gmail_extra"><div class="gmail_quote"><blockquote>{request}</blockquote></div></div>'
            "<style>body { color: blue; }</style></body></html>"
        )
        plain = f"{cover}\r\n> {request}"

        def part(mime, text):
            return {"mimeType": mime, "body": {"data": base64.urlsafe_b64encode(text.encode()).decode().rstrip("=")}}

        # An inline picture can split one forward into two plain body sections.
        mixed = {"mimeType": "multipart/mixed", "parts": [
            part("text/plain", cover),
            {"mimeType": "image/png", "body": {"attachmentId": "picture"}},
            part("text/plain", f"> {request}"),
        ]}
        cases = [
            ("Fwd: Collection plan", part("text/html", html), f"{cover}\n{request}"),
            ("Fw: Original request", part("text/html", f"<blockquote>{request}</blockquote>"), request),
            ("FW: Field notes", part("text/plain", plain), f"{cover}\n> {request}"),
            ("Fwd: Workshop photo", mixed, f"{cover}\n> {request}"),
            ("Re: Collection plan", part("text/html", html), cover),
            ("Re: Fwd: Field notes", part("text/plain", plain), cover),
        ]
        messages = {}
        for n, (subject, payload, _) in enumerate(cases):
            payload["headers"] = [{"name": "Subject", "value": subject}, {"name": "From", "value": "ana@example.test"}]
            messages[str(n)] = {
                "id": str(n), "threadId": f"thread-{n}", "internalDate": "1796803200000",
                "snippet": "Short preview", "payload": payload,
            }
        api = Mock(spec_set=["get", "list"])
        api.list.return_value.execute.return_value = {
            "messages": [{"id": k, "threadId": m["threadId"]} for k, m in messages.items()]}
        api.get.side_effect = lambda *, id, **_: SimpleNamespace(execute=lambda: messages[id])
        service = SimpleNamespace(users=lambda: SimpleNamespace(messages=lambda: api))
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        settings = validate({k: {"enabled": k == "gmail"}
                             for k in ("gmail", "chat", "calendar", "drive_transcripts", "jira", "github")})
        config = build_config(settings, root)
        path = root / "config.yaml"
        path.write_text(yaml.safe_dump(config), encoding="utf-8")
        with (
            patch("connectors.auth.get_credentials", return_value=object()),
            patch("connectors.auth.build_service", return_value=service),
            patch("connectors.rate_limit.time.sleep"),
            patch("socket.socket.connect", side_effect=AssertionError("unexpected connection")),
            patch("socket.getaddrinfo", side_effect=AssertionError("unexpected DNS query")),
            patch("sys.argv", ["app.py", "--config", str(path), "export", "--no-copy"]),
            redirect_stdout(io.StringIO()),
        ):
            app.main()
        expected_bodies = {subject: expected for subject, _, expected in cases}
        stored = [r["payload"] for r in app.get_db(config).get_raw_items("gmail")]
        self.assertEqual({m["subject"]: m["body"] for m in stored}, expected_bodies)
        (export,) = (root / "exports").glob("B-*.txt")
        data = json.loads(export.read_text(encoding="utf-8").split("\nDATA\n")[1])
        self.assertEqual(
            {g["subject"]: m["text"] for g in data["groups"] for m in g["messages"]},
            expected_bodies,
        )
