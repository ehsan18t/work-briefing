from __future__ import annotations

import json
import os
import random
import socket
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager
from dataclasses import dataclass, replace
from typing import Any

from core.models import DailyCounter, DailyLimitReached, ModelSpec, Pacer

try:
    from dotenv import load_dotenv
except ImportError:
    load_dotenv = None

Messages = list[tuple[str, str]]


@dataclass
class LLMResult:
    text: str
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0


class HTTPStatusError(RuntimeError):
    def __init__(self, code: int, body: str):
        super().__init__(f"HTTP {code}: {body[:400]}")
        self.code = code


def _status_of(exc: Exception) -> int | None:
    code = getattr(exc, "code", None)
    return code if isinstance(code, int) else None


def _is_daily_limit(exc: Exception) -> bool:
    text = str(exc).lower().replace("_", "").replace(" ", "")
    return _status_of(exc) == 429 and "perday" in text


def _is_network(exc: Exception) -> bool:
    # urllib stores socket errors in reason, not necessarily in the exception chain.
    # Do not infer retryability from a message, an HTTP status, or an incidental context.
    seen: set[int] = set()
    while isinstance(exc, urllib.error.URLError):
        if isinstance(exc, urllib.error.HTTPError) or id(exc) in seen:
            return False
        seen.add(id(exc))
        cause = exc.reason if isinstance(exc.reason, Exception) else exc.__cause__
        if not isinstance(cause, Exception):
            return False
        exc = cause
    if isinstance(exc, socket.gaierror):
        return exc.errno == socket.EAI_AGAIN
    if seen:
        return isinstance(exc, (TimeoutError, ConnectionError))
    # google-genai's HTTP library has its own exceptions, unrelated to ConnectionError.
    names = {c.__name__ for c in type(exc).__mro__}
    return isinstance(exc, (TimeoutError, ConnectionError)) or "TransportError" in names


class _NotSent(Exception):
    """The request failed before it could be delivered."""

    def __init__(self, reason: Exception):
        super().__init__(str(reason))
        self.reason = reason


@contextmanager
def _preparing_request():
    try:
        yield
    except Exception as exc:
        raise _NotSent(exc) from exc


def _failed_to_connect(exc: Exception) -> bool:
    # Only use explicit urllib reasons while opening the original request.
    # A timeout or reset alone does not show whether bytes were sent.
    seen: set[int] = set()
    while isinstance(exc, urllib.error.URLError):
        if isinstance(exc, urllib.error.HTTPError) or id(exc) in seen:
            return False
        seen.add(id(exc))
        if not isinstance(exc.reason, Exception):
            return False
        exc = exc.reason
    return isinstance(exc, (socket.gaierror, ConnectionRefusedError, ssl.SSLCertVerificationError))


class LLMClient:
    def __init__(
        self,
        spec: ModelSpec,
        counter: DailyCounter,
        pacer: Pacer | None = None,
        *,
        api_key: str | None = None,
    ):
        if api_key is None and load_dotenv is not None:
            load_dotenv()
        self.spec = spec
        self.counter = counter
        self.pacer = pacer or Pacer(spec)
        if api_key is not None:
            self.api_key = api_key.strip()
        else:
            self.api_key = os.environ.get(spec.api_key_env, "").strip() if spec.api_key_env else ""
        self._genai: Any = None
        if spec.provider == "gemini":
            if not self.api_key:
                raise RuntimeError(f"{spec.api_key_env} is not set in .env (model {spec.name}).")
            from google import genai

            self._genai = genai.Client(api_key=self.api_key)

    def count_tokens(self, text: str) -> int:
        if self._genai is not None:
            try:
                res = self._genai.models.count_tokens(model=self.spec.id, contents=text)
                return int(res.total_tokens or 0)
            except Exception as exc:
                print(f"       [{self.spec.name}] Token count unavailable ({exc}), estimating.")
        # Dense text (IDs, Bangla, Arabic) needs more tokens than characters / 4.
        return len(text) // 3

    def generate(
        self,
        messages: Messages,
        *,
        step: str,
        schema: dict[str, Any] | None = None,
        max_retries: int = 3,
    ) -> LLMResult:
        estimate = sum(len(t) for _, t in messages) // 4 + 1500
        for attempt in range(max_retries + 1):
            if self.counter.left(self.spec) <= 0:
                raise DailyLimitReached(
                    f"{self.spec.name} has used its {self.spec.rpd} requests for today (resets midnight Pacific)."
                )
            self.pacer.acquire(estimate)
            try:
                res = self._call(messages, step, schema)
            except Exception as failure:
                exc = failure.reason if isinstance(failure, _NotSent) else failure
                if _is_daily_limit(exc):
                    raise DailyLimitReached(
                        f"{self.spec.name} reached its daily limit at the provider."
                    ) from exc
                code = _status_of(exc)
                rejected = code in (429, 500, 502, 503, 504)
                transient = rejected or _is_network(exc)
                # Local allowance policy, not provider billing. Preserve explicit transient
                # rejection handling; count unknown delivery even when it is retryable.
                if not isinstance(failure, _NotSent) and not rejected:
                    self.counter.add(self.spec)
                if not transient or attempt >= max_retries:
                    raise RuntimeError(f"{self.spec.name}: {exc}") from exc
                wait = min(65.0, 2**attempt * 8.0) + random.uniform(0.5, 2.5)
                print(f"       [{self.spec.name}] {type(exc).__name__}, retrying in {wait:.0f}s...")
                time.sleep(wait)
                continue
            self.counter.add(self.spec)
            self.pacer.record_actual(res.total_tokens)
            return res
        raise RuntimeError("LLM call exhausted retries.")

    def _call(self, messages: Messages, step: str, schema: dict[str, Any] | None) -> LLMResult:
        if self.spec.provider == "gemini":
            return self._call_gemini(messages, self.spec.thinking.get(step), schema)
        if self.spec.provider == "xai_responses":
            return self._call_responses(messages)
        return self._call_openai(messages, schema)

    def _call_gemini(
        self, messages: Messages, thinking: str | None, schema: dict[str, Any] | None
    ) -> LLMResult:
        with _preparing_request():
            from google.genai import types

            options: dict[str, Any] = {}
            if thinking:
                options["thinking_config"] = types.ThinkingConfig(
                    thinking_level=types.ThinkingLevel[thinking.upper()]
                )
            if schema:
                options["response_mime_type"] = "application/json"
                options["response_json_schema"] = schema
            contents = [
                types.Content(
                    role="model" if role == "model" else "user",
                    parts=[types.Part.from_text(text=text)],
                )
                for role, text in messages
            ]
            config = types.GenerateContentConfig(http_options=types.HttpOptions(timeout=600_000), **options)
        resp = self._genai.models.generate_content(model=self.spec.id, contents=contents, config=config)
        usage = resp.usage_metadata
        return LLMResult(
            text=(resp.text or "").strip(),
            input_tokens=int(getattr(usage, "prompt_token_count", 0) or 0),
            output_tokens=int(getattr(usage, "candidates_token_count", 0) or 0),
            total_tokens=int(getattr(usage, "total_token_count", 0) or 0),
        )

    def _post_json(self, url: str, payload: dict[str, Any]) -> dict[str, Any]:
        with _preparing_request():
            headers = {"Content-Type": "application/json", "User-Agent": "work-briefing/1.0"}
            if self.api_key:
                headers["Authorization"] = f"Bearer {self.api_key}"
            req = urllib.request.Request(
                url,
                data=json.dumps(payload).encode("utf-8"),
                headers=headers,
                method="POST",
            )
            # urllib defers host/port checks to open(). Validate only the configured
            # endpoint here; a malformed redirect may follow a delivered request.
            if req.type in ("http", "https"):
                endpoint = urllib.parse.urlsplit(req.full_url)
                if not endpoint.hostname:
                    raise ValueError("Model URL has no host")
                _ = endpoint.port  # Raises for nonnumeric or out-of-range ports.
        try:
            response = urllib.request.urlopen(req, timeout=600)
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", "replace")
            exc.close()
            raise HTTPStatusError(exc.code, body) from exc
        except OSError as exc:
            if not getattr(req, "redirect_dict", None) and _failed_to_connect(exc):
                raise _NotSent(exc) from exc
            raise
        with response as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _call_openai(self, messages: Messages, schema: dict[str, Any] | None) -> LLMResult:
        url = f"{self.spec.base_url or 'https://api.openai.com/v1'}/chat/completions"
        payload: dict[str, Any] = {
            "model": self.spec.id,
            "messages": [
                {"role": "assistant" if role == "model" else "user", "content": text}
                for role, text in messages
            ],
        }
        if schema:
            payload["response_format"] = {"type": "json_object"}
        try:
            data = self._post_json(url, payload)
        except HTTPStatusError as exc:
            if schema and exc.code == 400 and "response_format" in str(exc).lower():
                payload.pop("response_format", None)
                data = self._post_json(url, payload)
            else:
                raise
        usage = data.get("usage") or {}
        content = ((data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
        return LLMResult(
            text=str(content).strip(),
            input_tokens=int(usage.get("prompt_tokens", 0)),
            output_tokens=int(usage.get("completion_tokens", 0)),
            total_tokens=int(usage.get("total_tokens", 0)),
        )

    def _call_responses(self, messages: Messages) -> LLMResult:
        url = f"{self.spec.base_url or 'https://api.grok.com/v1'}/responses"
        payload: dict[str, Any] = {
            "model": self.spec.id,
            "input": [
                {"role": "assistant" if role == "model" else "user", "content": text}
                for role, text in messages
            ],
            "store": False,
        }
        data = self._post_json(url, payload)
        parts: list[str] = []
        for item in data.get("output") or []:
            if not isinstance(item, dict) or item.get("type") != "message" or item.get("role") != "assistant":
                continue
            for block in item.get("content") or []:
                if isinstance(block, dict) and block.get("type") == "output_text" and isinstance(block.get("text"), str):
                    parts.append(block["text"])
        usage = data.get("usage") or {}
        return LLMResult(
            text="".join(parts).strip(),
            input_tokens=int(usage.get("input_tokens", 0)),
            output_tokens=int(usage.get("output_tokens", 0)),
            total_tokens=int(usage.get("total_tokens", 0)),
        )


class FallbackLLMClient:
    """Tries an ordered list of LLMClients in preset priority order."""

    def __init__(
        self,
        clients: list[LLMClient],
        preset_name: str = "",
        *,
        counter: Any = None,
        exhausted: set[tuple[str, str]] | None = None,
    ):
        if not clients:
            raise ValueError("FallbackLLMClient requires at least one client.")
        self.clients = clients
        self.preset_name = preset_name
        self._counter = counter
        self.exhausted: set[tuple[str, str]] = exhausted if exhausted is not None else set()
        primary = clients[0].spec
        if len(clients) == 1:
            self.spec = primary
        else:
            self.spec = replace(
                primary,
                chunk_input=min(c.spec.chunk_input for c in clients),
                chunk_output=min(c.spec.chunk_output for c in clients),
            )

    def _route_available(self, client: Any) -> bool:
        if (client.spec.provider, client.spec.id) in self.exhausted:
            return False
        counter = getattr(client, "counter", None) or self._counter
        return counter.left(client.spec) > 0 if counter is not None else True

    def has_quota(self) -> bool:
        return any(self._route_available(c) for c in self.clients)

    def count_tokens(self, text: str) -> int:
        for client in self.clients:
            if self._route_available(client):
                return client.count_tokens(text)
        return self.clients[0].count_tokens(text)

    def generate(
        self,
        messages: Messages,
        *,
        step: str,
        schema: dict[str, Any] | None = None,
        max_retries: int = 3,
    ) -> LLMResult:
        last_error: Exception | None = None
        all_quota = True
        for idx, client in enumerate(self.clients):
            has_next = idx < len(self.clients) - 1
            if not self._route_available(client):
                last_error = DailyLimitReached(f"{client.spec.name} reached its daily request limit.")
                if has_next:
                    print(f"       [ai] {client.spec.name} daily limit reached, trying {self.clients[idx + 1].spec.name}...")
                continue
            call_kwargs: dict[str, Any] = {"step": step}
            if schema is not None:
                call_kwargs["schema"] = schema
            if has_next or max_retries != 3:
                call_kwargs["max_retries"] = 1 if has_next else max_retries
            try:
                return client.generate(messages, **call_kwargs)
            except DailyLimitReached as exc:
                self.exhausted.add((client.spec.provider, client.spec.id))
                last_error = exc
                if has_next:
                    print(f"       [ai] {client.spec.name} daily limit reached, trying {self.clients[idx + 1].spec.name}...")
            except RuntimeError as exc:
                all_quota = False
                last_error = exc
                if has_next:
                    summary = str(exc).splitlines()[0][:120]
                    print(f"       [ai] {client.spec.name} failed ({summary}), falling back to {self.clients[idx + 1].spec.name}...")
        if all_quota and isinstance(last_error, DailyLimitReached):
            raise last_error
        if last_error is not None:
            raise RuntimeError(str(last_error)) from last_error
        raise RuntimeError("No AI routes available in preset.")
