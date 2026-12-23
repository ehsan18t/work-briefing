"""Preset-only AI routing, provider transports, fallback ordering, and secret redaction."""
from __future__ import annotations

import io
import json
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

import test_hosted
from core.llm import FallbackLLMClient, LLMClient, LLMResult
from core.models import DailyCounter, DailyLimitReached, ModelSpec
from jobs import broker, refresh
from test_transcript_response import reply


class _FakeResponse:
    def __init__(self, payload: dict):
        self._data = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._data

    def __enter__(self) -> _FakeResponse:
        return self

    def __exit__(self, *_: object) -> None:
        return None


class ProviderTransportsAndFallback(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.counter = DailyCounter(self.tmp / "usage.json")

    def test_openai_compat_uses_direct_key_user_agent_and_retries_without_response_format(self):
        spec = ModelSpec(
            "OpenCode", "openai_compat", "", "https://opencode.ai/inference/openai/v1",
            "deepseek-v4.1-flash", {}, 30, 250_000, 2_000, 60_000, 16_000,
        )
        client = LLMClient(spec, self.counter, api_key="oc-direct-secret")
        seen: list[tuple[str, dict[str, str], dict]] = []

        def fake_open(req, timeout=0):
            body = json.loads(req.data.decode("utf-8"))
            seen.append((req.full_url, dict(req.header_items()), body))
            if len(seen) == 1:
                raise urllib.error.HTTPError(
                    req.full_url, 400, "Bad Request", {},
                    io.BytesIO(b'{"error":{"message":"Unsupported parameter: response_format"}}'),
                )
            return _FakeResponse({
                "choices": [{"message": {"role": "assistant", "content": '{"ok":true}'}}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
            })

        with mock.patch("urllib.request.urlopen", side_effect=fake_open):
            res = client.generate([("user", "hello")], step="extract", schema={"type": "object"})
        self.assertEqual(res.text, '{"ok":true}')
        self.assertEqual(res.total_tokens, 15)
        self.assertEqual(len(seen), 2)
        self.assertEqual(seen[0][0], "https://opencode.ai/inference/openai/v1/chat/completions")
        self.assertEqual(seen[0][1].get("Authorization"), "Bearer oc-direct-secret")
        self.assertEqual(seen[0][1].get("User-agent"), "work-briefing/1.0")
        self.assertIn("response_format", seen[0][2])
        self.assertNotIn("response_format", seen[1][2])

    def test_xai_responses_transport_parses_message_output_text(self):
        spec = ModelSpec(
            "xAI", "xai_responses", "", "https://api.grok.com/v1",
            "grok-4.7", {}, 30, 250_000, 1_000, 60_000, 16_000,
        )
        client = LLMClient(spec, self.counter, api_key="xai-key")
        seen = []

        def fake_open(req, timeout=0):
            seen.append((req.full_url, json.loads(req.data.decode("utf-8"))))
            return _FakeResponse({
                "output": [
                    {"type": "reasoning", "summary": []},
                    {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "hello "}, {"type": "output_text", "text": "world"}],
                    },
                ],
                "usage": {"input_tokens": 8, "output_tokens": 2, "total_tokens": 10},
            })

        with mock.patch("urllib.request.urlopen", side_effect=fake_open):
            res = client.generate([("user", "hi")], step="extract")
        self.assertEqual(res.text, "hello world")
        self.assertEqual(res.total_tokens, 10)
        self.assertEqual(seen[0][0], "https://api.grok.com/v1/responses")
        self.assertIs(seen[0][1]["store"], False)

    def test_fallback_client_tries_routes_in_order_on_error_and_quota(self):
        s1 = ModelSpec("First", "openai_compat", "", "https://a.invalid", "m1", {}, 30, 100_000, 10, 60_000, 16_000)
        s2 = ModelSpec("Second", "openai_compat", "", "https://b.invalid", "m2", {}, 30, 100_000, 10, 16_000, 4_096)
        c1 = LLMClient(s1, self.counter, api_key="k1")
        c2 = LLMClient(s2, self.counter, api_key="k2")
        calls: list[tuple[str, int]] = []

        def fail_first(messages, *, step, schema=None, max_retries=3):
            calls.append(("First", max_retries))
            raise RuntimeError("First: 503 UNAVAILABLE")

        def succeed_second(messages, *, step, schema=None, max_retries=3):
            calls.append(("Second", max_retries))
            return LLMResult("ok-from-second")

        c1.generate = fail_first  # type: ignore[method-assign]
        c2.generate = succeed_second  # type: ignore[method-assign]
        fb = FallbackLLMClient([c1, c2], preset_name="Daily", counter=self.counter)
        # Conservative chunk limits use the minimum across routes.
        self.assertEqual((fb.spec.chunk_input, fb.spec.chunk_output), (16_000, 4_096))
        self.assertEqual(fb.generate([("user", "hi")], step="extract").text, "ok-from-second")
        self.assertEqual(calls, [("First", 1), ("Second", 3)])

    def test_fallback_raises_daily_limit_when_all_routes_exhaust_quota(self):
        s1 = ModelSpec("First", "openai_compat", "", "https://a.invalid", "m1", {}, 30, 100_000, 10, 60_000, 16_000)
        s2 = ModelSpec("Second", "openai_compat", "", "https://b.invalid", "m2", {}, 30, 100_000, 10, 60_000, 16_000)
        c1 = LLMClient(s1, self.counter, api_key="k1")
        c2 = LLMClient(s2, self.counter, api_key="k2")
        c1.generate = mock.Mock(side_effect=DailyLimitReached("m1 limit"))  # type: ignore[method-assign]
        c2.generate = mock.Mock(side_effect=DailyLimitReached("m2 limit"))  # type: ignore[method-assign]
        exhausted: set[tuple[str, str]] = set()
        fb = FallbackLLMClient([c1, c2], counter=self.counter, exhausted=exhausted)
        with self.assertRaises(DailyLimitReached):
            fb.generate([("user", "hi")], step="extract")
        self.assertFalse(fb.has_quota())
        self.assertEqual(exhausted, {("openai_compat", "m1"), ("openai_compat", "m2")})


class BrokerAndHostedPresets(unittest.TestCase):
    def test_fetch_ai_routes_validates_origin_and_handles_http_codes(self):
        with self.assertRaises(broker.BrokerError):
            broker.fetch_ai_routes("http://insecure.invalid", "wbj_test")

        err_404 = urllib.error.HTTPError("https://app.invalid/api/job/ai-routes", 404, "Not Found", {}, io.BytesIO(b""))
        with mock.patch("urllib.request.urlopen", side_effect=err_404):
            self.assertIsNone(broker.fetch_ai_routes("https://app.invalid", "wbj_test"))

        err_401 = urllib.error.HTTPError("https://app.invalid/api/job/ai-routes", 401, "Unauthorized", {}, io.BytesIO(b"{}"))
        with mock.patch("urllib.request.urlopen", side_effect=err_401):
            with self.assertRaisesRegex(broker.BrokerError, "job key refused"):
                broker.fetch_ai_routes("https://app.invalid", "wbj_bad")

        err_503 = urllib.error.HTTPError(
            "https://app.invalid/api/job/ai-routes", 503, "Unavailable", {},
            io.BytesIO(b'{"error":"ai_key_unavailable"}'),
        )
        with mock.patch("urllib.request.urlopen", side_effect=err_503):
            with self.assertRaisesRegex(broker.BrokerError, "PROVIDER_CREDENTIALS_ENCRYPTION_KEY"):
                broker.fetch_ai_routes("https://app.invalid", "wbj_test")

    def test_build_stage_client_maps_all_five_catalog_providers_and_registers_secrets(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        counter = DailyCounter(tmp / "usage.json")
        registered: list[str] = []
        stage = {
            "preset_id": "p1",
            "preset_name": "All Five",
            "routes": [
                {"id": "1", "name": "OC", "provider": "opencode_console", "protocol": "chat_completions", "model": "deepseek-v4.1-flash", "account_id": None, "api_key": "k-oc"},
                {"id": "2", "name": "DS", "provider": "deepseek", "protocol": "chat_completions", "model": "deepseek-flash", "account_id": None, "api_key": "k-ds"},
                {"id": "3", "name": "CF", "provider": "cloudflare", "protocol": "chat_completions", "model": "@cf/meta/llama-3.1-8b-instruct", "account_id": "a" * 32, "api_key": "k-cf"},
                {"id": "4", "name": "XAI", "provider": "xai", "protocol": "responses", "model": "grok-4.7", "account_id": None, "api_key": "k-xai"},
                {"id": "5", "name": "GEM", "provider": "gemini", "protocol": "generate_content", "model": "gemini-helium", "account_id": None, "api_key": "k-gem"},
                {"id": "6", "name": "GEM-OAI", "provider": "gemini", "protocol": "chat_completions", "model": "gemini-helium", "account_id": None, "api_key": "k-gem2"},
            ],
        }
        client = broker.build_stage_client(stage, counter, register_secret=registered.append)
        self.assertIsNotNone(client)
        self.assertEqual(len(client.clients), 6)
        self.assertEqual(registered, ["k-oc", "k-ds", "k-cf", "k-xai", "k-gem", "k-gem2"])
        self.assertEqual(client.clients[0].spec.base_url, "https://opencode.ai/inference/openai/v1")
        self.assertEqual(client.clients[1].spec.base_url, "https://api.deepseek.com")
        self.assertEqual(client.clients[2].spec.base_url, f"https://api.cloudflare.com/client/v4/accounts/{'a' * 32}/ai/v1")
        self.assertEqual(client.clients[3].spec.provider, "xai_responses")
        self.assertEqual(client.clients[4].spec.provider, "gemini")
        self.assertEqual(client.clients[5].spec.base_url, "https://generativelanguage.googleapis.com/v1beta/openai")

    def test_refresh_uses_morning_context_for_schedule_and_never_falls_back_to_gemini(self):
        job = test_hosted.JobRun()
        job.setUp()
        # Even if legacy GEMINI_API_KEY is somehow set in the environment, refresh ignores it.
        job.env["GEMINI_API_KEY"] = "legacy-gemini-key-must-be-ignored"
        job.env["BRIEFING_API_URL"] = "https://briefing.example.com"
        job.env["BRIEFING_JOB_KEY"] = "wbj_test"
        job.remote.execute("UPDATE runs SET trigger = 'schedule' WHERE id = ?", (job.run_id,))
        job.remote.execute(
            "INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,status,updated_at) "
            "VALUES ('F','Standup','2026-12-08T10:00:00Z','Ana: ship it','pending_extraction','x')"
        )
        seen_contexts: list[str] = []
        seen_endpoints: list[tuple[str, str]] = []

        def fake_fetch_routes(api_url: str, job_key: str, context: str = "interactive"):
            seen_contexts.append(context)
            return test_hosted.preset_routes(
                context=context,
                api_key="oc-secret-should-be-redacted",
                # Leave task_note_extraction unassigned to confirm no Gemini fallback runs.
                extraction=[],
                review=[],
            )

        def fake_open(req, timeout=0):
            seen_endpoints.append((req.full_url, dict(req.header_items()).get("Authorization", "")))
            return _FakeResponse({
                "choices": [{"message": {"role": "assistant", "content": reply()}}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30},
            })

        out = io.StringIO()
        env = {**job.env, "BRIEFING_DEBUG": "false", "GITHUB_TOKEN": "gh"}
        with mock.patch.dict("os.environ", env, clear=True), \
                mock.patch.object(refresh, "Hrana", lambda url, token: job.remote), \
                mock.patch("jobs.broker.fetch_ai_routes", side_effect=fake_fetch_routes), \
                mock.patch("urllib.request.urlopen", side_effect=fake_open), \
                mock.patch("app.run_all_syncs", lambda *a, **kw: set()), \
                mock.patch("jobs.discover.discover", lambda config: {}), \
                mock.patch("sys.stdout", out), mock.patch("sys.stderr", out):
            code = refresh.main()

        self.assertEqual(code, 0, out.getvalue())
        self.assertEqual(seen_contexts, ["morning"])
        self.assertEqual(
            seen_endpoints,
            [("https://opencode.ai/inference/openai/v1/chat/completions", "Bearer oc-secret-should-be-redacted")],
        )
        self.assertEqual(job.remote.execute("SELECT status FROM transcripts")[0]["status"], "extracted")
        row = job.run_row()
        ai = json.loads(row["sources_json"])["ai"]
        self.assertEqual(ai["state"], "partial")
        self.assertIn("No preset assigned for Task and note extraction", ai["detail"])
        self.assertNotIn("oc-secret-should-be-redacted", row["log"])
        self.assertNotIn("oc-secret-should-be-redacted", out.getvalue())
        self.assertIn("ai-presets (morning): transcript=Daily Briefing [OpenCode]", row["log"])

    def test_unassigned_presets_report_not_configured_even_when_legacy_gemini_key_exists(self):
        job = test_hosted.JobRun()
        job.setUp()
        job.env["GEMINI_API_KEY"] = "legacy-key"
        job.env["BRIEFING_API_URL"] = "https://briefing.example.com"
        job.env["BRIEFING_JOB_KEY"] = "wbj_test"
        code, _ = job.run_job(lambda *a, **kw: set())
        self.assertEqual(code, 0)
        ai = json.loads(job.run_row()["sources_json"])["ai"]
        self.assertEqual(ai["state"], "not_configured")
        self.assertIn("AI connections and presets", ai["detail"])


if __name__ == "__main__":
    unittest.main()
