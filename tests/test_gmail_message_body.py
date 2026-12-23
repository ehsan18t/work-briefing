"""Gmail body selection through local CLI exports and hosted extraction checkpoints."""
from __future__ import annotations

import base64
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

import yaml

import app
from connectors.gmail import _extract_body
from core import extract
from core.groups import estimate_tokens
from core.llm import LLMResult
from jobs import refresh
from jobs.settings import build_config, validate
from test_hosted import workspace


def part(mime, *children, text=None, filename="", headers=(), attachment_id=None):
    body = {}
    if text is not None:
        data = text.encode("utf-8")
        body = {"size": len(data), "data": base64.urlsafe_b64encode(data).decode().rstrip("=")}
    if attachment_id:
        body = {"size": 256, "attachmentId": attachment_id}
    return {"mimeType": mime, "filename": filename, "body": body, "parts": list(children),
            "headers": [{"name": k, "value": v} for k, v in headers]}


class BodySelection(unittest.TestCase):
    def test_attachment_role_excludes_the_entire_part_before_body_selection(self):
        body = part("text/html", text="<p>Thursday is confirmed.</p>")
        attached_text = part("text/plain", text="Readme for the enclosed workbook.")
        for enclosure in (
            part("text/plain", text="Notes", filename="notes.txt"),
            part("text/plain", text="Notes", headers=[("cOnTeNt-dIsPoSiTion", "ATTACHMENT")]),
            part("text/plain", text="Notes", headers=[("Content-Disposition", 'inline; filename="notes.txt"')]),
            part("text/plain", text="Notes", headers=[("Content-Type", 'text/plain; name="notes.txt"')]),
            part("multipart/alternative", attached_text, filename="agenda.mime"),
            part("multipart/alternative", attached_text, headers=[("Content-Disposition", "attachment")]),
            part("message/rfc822", attached_text),
            part("text/plain", filename="minutes.txt", attachment_id="stored-separately"),
        ):
            for siblings in ((enclosure, body), (body, enclosure)):
                with self.subTest(enclosure=enclosure, first=siblings[0]["mimeType"]):
                    self.assertEqual(_extract_body(part("multipart/mixed", *siblings)), "Thursday is confirmed.")
            self.assertEqual(_extract_body(enclosure), "")

    def test_alternative_preference_is_local_to_the_body(self):
        plain = part("text/plain", text="Loom schedule", headers=[("Content-Disposition", "inline")])
        html = part("text/html", text="<p>Printable loom schedule</p>")
        for siblings in ((plain, html), (html, plain)):
            self.assertEqual(_extract_body(part("multipart/alternative", *siblings)), "Loom schedule")
        self.assertEqual(_extract_body(part("multipart/alternative", part("text/plain", text=" \r\n"), html)),
                         "Printable loom schedule")
        # A later inline section has alternatives of its own. Its plain rendering
        # cannot replace the preceding HTML section or be duplicated by its HTML.
        note = part("multipart/alternative", part("text/html", text="Printable note"), part("text/plain", text="Note"))
        self.assertEqual(_extract_body(part("multipart/mixed", html, note)), "Printable loom schedule\nNote")

    def test_related_uses_only_the_designated_root_or_the_first_part(self):
        html = part("text/html", text="<p>Travel plan</p>", headers=[("Content-ID", "<main>")])
        resource = part("text/plain", text="Map legend", headers=[("Content-ID", "<map>")])
        self.assertEqual(_extract_body(part("multipart/related", html, resource)), "Travel plan")
        related = part("multipart/related", resource, html,
                       headers=[("Content-Type", 'multipart/related; type="text/html"; start="<main>"')])
        self.assertEqual(_extract_body(related), "Travel plan")
        related["parts"] = [resource]
        self.assertEqual(_extract_body(related), "")


COVER = "Please see the revised collection plan."
REQUEST = "Bring the samples to the workshop."
REPLY = "We have reserved a table for the workshop."
FWD = "Fwd: Collection plan"
FW = "FW: Field notes"
RE = "Re: Fwd: Workshop"
RE_HTML = "Re: Collection plan"
ENCLOSED = "Enclosed correspondence"
PROOF = "Workshop print proof"
MAP = "Fwd: Workshop map"
EXPECTED = {FWD: COVER + "\n" + REQUEST, FW: COVER + "\n> " + REQUEST, RE: REPLY, RE_HTML: COVER,
            ENCLOSED: "Short preview", PROOF: "Here is the print proof.\nPlease confirm it before Friday.",
            MAP: "Here is the new map.\n> Use the side entrance."}


def fixture_messages():
    quoted = '<div class="gmail_extra"><div class="gmail_quote"><blockquote>' + REQUEST + '</blockquote></div></div>'
    html = "<html><head><title>Collection</title></head><body><p>" + COVER + "</p>" + quoted + "</body></html>"
    html_forward = part("multipart/mixed",
                        part("text/html", text=html),
                        part("text/plain", text="Archive contents", filename="archive.txt"),
                        part("application/pdf", filename="map.pdf", attachment_id="saved-map"))
    html_reply = part("text/html", text=html)
    plain_forward = part("text/plain", text=COVER + "\r\n> " + REQUEST)
    plain_reply = part("multipart/alternative",
                       part("text/plain", text=REPLY + "\nOn Monday, Ana wrote:\n> " + REQUEST),
                       part("text/html", text="<p>Printable copy of the reply</p>"))
    attachment_only = part("multipart/mixed", part("message/rfc822", part("multipart/alternative",
                           part("text/plain", text="Enclosed message body.")), filename="original.eml"))
    inline = [("Content-Disposition", "inline")]
    picture = part("image/png", filename="preview.png", headers=inline, attachment_id="saved-picture")
    proof = part("multipart/mixed", part("text/plain", text="Here is the print proof.\r\n", headers=inline),
                 picture, part("text/plain", text="Please confirm it before Friday.\r\n", headers=inline),
                 part("text/plain", text="Paper stock details", filename="stock.txt"))
    map_mail = part("multipart/mixed", part("text/html", text="<p>Here is the new map.</p>"),
                    picture, part("text/plain", text="> Use the side entrance."))
    messages = {}
    for i, (subject, payload) in enumerate(((FWD, html_forward), (FW, plain_forward), (RE, plain_reply),
                                             (RE_HTML, html_reply), (ENCLOSED, attachment_only), (PROOF, proof),
                                             (MAP, map_mail))):
        key = str(i)
        payload["headers"] += [{"name": "Subject", "value": subject}, {"name": "From", "value": "ana@example.test"}]
        messages[key] = {"id": key, "threadId": "thread-" + key, "internalDate": "1796803200000",
                         "snippet": "Short preview", "payload": payload}
    return messages


class ReaderPaths(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.settings = validate({k: {"enabled": k == "gmail"}
                                  for k in ("gmail", "chat", "calendar", "drive_transcripts", "jira", "github")})
        self.messages = fixture_messages()
        self.api = Mock(spec_set=["get", "list", "attachments"])
        self.api.list.return_value.execute.return_value = {
            "messages": [{k: m[k] for k in ("id", "threadId")} for m in self.messages.values()]}
        self.api.get.side_effect = lambda *, id, **_: SimpleNamespace(execute=lambda: self.messages[id])
        self.api.attachments.side_effect = AssertionError("No attachment reads")
        users = SimpleNamespace(messages=lambda: self.api)
        self.enterContext(patch("connectors.auth.get_credentials", return_value=object()))
        self.enterContext(patch("connectors.auth.build_service", return_value=SimpleNamespace(users=lambda: users)))
        self.enterContext(patch("socket.socket.connect", side_effect=AssertionError("external connection")))
        self.enterContext(patch("socket.getaddrinfo", side_effect=AssertionError("external DNS")))
        self.enterContext(patch("connectors.rate_limit.time.sleep"))
        self.enterContext(redirect_stdout(io.StringIO()))

    def assert_cached(self):
        self.assertEqual(self.api.list.call_count, 2)
        self.assertCountEqual(self.api.get.call_args_list,
                              [call(userId="me", id=k, format="full") for k in self.messages])
        self.api.attachments.assert_not_called()

    def assert_bodies(self, bodies, key):
        self.assertEqual({sub: msg[key] for sub, msg in bodies.items()}, EXPECTED)
        self.assertEqual(bodies[FWD]["attachments"], ["archive.txt", "map.pdf"])
        self.assertEqual(bodies[ENCLOSED]["attachments"], ["original.eml"])
        self.assertEqual(bodies[PROOF]["attachments"], ["preview.png", "stock.txt"])
        self.assertEqual(bodies[MAP]["attachments"], ["preview.png"])

    def check_input(self, data):
        self.assert_bodies({g["subject"]: m for g in data["groups"] for m in g["messages"]}, "text")

    def test_cli_exports_corrected_bodies_without_refetching_on_repeat(self):
        config = build_config(self.settings, self.root)
        path = self.root / "config.yaml"
        path.write_text(yaml.safe_dump(config), encoding="utf-8")
        db = app.get_db(config)
        with patch("sys.argv", ["app.py", "--config", str(path), "export", "--no-copy"]):
            app.main()
            saved = db.get_raw_items("gmail")
            self.assert_bodies({r["payload"]["subject"]: r["payload"] for r in saved}, "body")
            (export,) = (self.root / "exports").glob("B-*.txt")
            self.check_input(json.loads(export.read_text(encoding="utf-8").split("\nDATA\n")[1]))
            app.main()
        self.assertEqual(db.get_raw_items("gmail"), saved)
        self.assertFalse(db.get_sync_value("source_error:gmail"))
        self.assert_cached()

    def test_hosted_extraction_checkpoints_the_same_bodies_exactly_once(self):
        remote = workspace(self.root)
        self.addCleanup(remote.conn.close)
        remote.execute("INSERT INTO settings(id,version,data_json,updated_at) VALUES (1,1,?,'now')",
                       (json.dumps(self.settings),))
        remote.execute("UPDATE google_connection SET status='connected', email='reader@example.test', generation=1")
        observed = []

        def generate(history, **_):
            data = json.loads(history[0][1].split("\nDATA\n")[1])
            observed.append(data)
            aliases = [m["a"] for g in data["groups"] for m in g["messages"]]
            return LLMResult(json.dumps({"batch_id": data["batch_id"], **{k: [] for k in extract.SECTIONS},
                                         "ignored": {"handled": aliases}}))

        def model(spec, counter, **_):
            return SimpleNamespace(spec=spec, counter=counter, count_tokens=estimate_tokens, generate=generate)

        self.enterContext(patch.object(refresh, "Hrana", return_value=remote))
        self.enterContext(patch("core.llm.LLMClient", model))
        self.enterContext(patch("jobs.broker.fetch_ai_routes", return_value={
            "context": "interactive",
            "stages": {
                "transcript_extraction": None,
                "task_note_extraction": {
                    "preset_id": "p1",
                    "preset_name": "Daily Briefing",
                    "routes": [{
                        "id": "c1",
                        "name": "OpenCode",
                        "provider": "opencode_console",
                        "protocol": "chat_completions",
                        "model": "deepseek-v4.1-flash",
                        "account_id": None,
                        "api_key": "fixture-oc-key",
                    }],
                },
                "evidence_review": {
                    "preset_id": "p1",
                    "preset_name": "Daily Briefing",
                    "routes": [{
                        "id": "c1",
                        "name": "OpenCode",
                        "provider": "opencode_console",
                        "protocol": "chat_completions",
                        "model": "deepseek-v4.1-flash",
                        "account_id": None,
                        "api_key": "fixture-oc-key",
                    }],
                },
            },
        }))
        for n in (1, 2):
            run = f"00000000-0000-4000-8000-{n:012d}"
            remote.execute("INSERT INTO runs(id,trigger,state,created_at) VALUES (?,'web','dispatched','now')", (run,))
            with patch.dict("os.environ", {"TURSO_DATABASE_URL": "https://fixture.invalid", "TURSO_AUTH_TOKEN": "fixture",
                                           "BRIEFING_API_URL": "https://fixture.invalid", "BRIEFING_JOB_KEY": "fixture",
                                           "BRIEFING_RUN_ID": run}, clear=True):
                self.assertEqual(refresh.main([]), 0)
            self.assertEqual(remote.execute("SELECT state FROM runs WHERE id=?", (run,))[0]["state"], "succeeded")
            rows = remote.execute("SELECT * FROM raw_items WHERE source_type='gmail' ORDER BY source_key")
            if n == 1:
                saved = rows
                payloads = [json.loads(row["payload_json"]) for row in rows]
                self.assert_bodies({p["subject"]: p for p in payloads}, "body")
                self.assertTrue(all(row["processed"] for row in rows))
            else:
                self.assertEqual(rows, saved)
        (batch,) = observed
        self.check_input(batch)
        self.assert_cached()
