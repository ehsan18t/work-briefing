from __future__ import annotations

import json
import os
import random
import time
import urllib.error
import urllib.request
from collections import deque
from dataclasses import dataclass
from typing import Any

try:
    from dotenv import load_dotenv
except ImportError:
    load_dotenv = None


@dataclass
class LLMResult:
    text: str
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0


class _DualQuotaPacer:
    """
    Enforces both RPM (Requests Per Minute) and TPM (Tokens Per Minute)
    over a rolling 62-second window so AI Studio Free Tier (15 RPM / 250K TPM)
    never trips rate limits during unattended runs.
    """

    def __init__(self, max_rpm: int = 12, max_tpm: int = 200000):
        self.max_rpm = max(1, max_rpm)
        self.max_tpm = max(10000, max_tpm)
        self.window_sec = 62.0
        self.min_gap_sec = 60.0 / self.max_rpm
        self._req_times: deque[float] = deque()
        self._token_events: deque[tuple[float, int]] = deque()
        self._tokens_in_window = 0
        self._last_call = 0.0

    def _prune(self, now: float) -> None:
        cutoff = now - self.window_sec
        while self._req_times and self._req_times[0] <= cutoff:
            self._req_times.popleft()
        while self._token_events and self._token_events[0][0] <= cutoff:
            _, tok = self._token_events.popleft()
            self._tokens_in_window -= tok

    def acquire(self, est_tokens: int) -> None:
        capped_est = min(est_tokens, self.max_tpm)
        while True:
            now = time.monotonic()
            self._prune(now)

            rpm_ok = len(self._req_times) < self.max_rpm
            tpm_ok = (self._tokens_in_window + capped_est <= self.max_tpm) or not self._token_events

            if rpm_ok and tpm_ok:
                gap = self.min_gap_sec - (now - self._last_call)
                if gap > 0:
                    time.sleep(gap)
                ts = time.monotonic()
                self._req_times.append(ts)
                self._token_events.append((ts, capped_est))
                self._tokens_in_window += capped_est
                self._last_call = ts
                return

            waits = []
            if not rpm_ok and self._req_times:
                waits.append((self._req_times[0] + self.window_sec) - now + 0.5)
            if not tpm_ok and self._token_events:
                waits.append((self._token_events[0][0] + self.window_sec) - now + 0.5)
            wait_sec = max(1.0, min(waits) if waits else 5.0)
            print(
                f"       [llm] Pacing {wait_sec:.1f}s "
                f"(window: {len(self._req_times)}/{self.max_rpm} RPM, "
                f"{self._tokens_in_window:,}/{self.max_tpm:,} TPM)..."
            )
            time.sleep(wait_sec)

    def adjust_actual_tokens(self, est_tokens: int, actual_tokens: int) -> None:
        if actual_tokens > 0 and self._token_events:
            ts, prev_est = self._token_events.pop()
            self._tokens_in_window = max(0, self._tokens_in_window - prev_est)
            self._token_events.append((ts, actual_tokens))
            self._tokens_in_window += actual_tokens


class LLMClient:
    def __init__(self, config: dict[str, Any]):
        if load_dotenv is not None:
            load_dotenv()

        llm_cfg = config.get("llm", {})
        self.provider = str(llm_cfg.get("provider", "gemini")).strip().lower()
        self.api_key_env = str(llm_cfg.get("api_key_env", "GEMINI_API_KEY")).strip()
        self.api_key = os.environ.get(self.api_key_env, "").strip()
        self.base_url = str(llm_cfg.get("base_url", "")).strip().rstrip("/")
        self.pacer = _DualQuotaPacer(
            max_rpm=int(llm_cfg.get("max_rpm", 12)),
            max_tpm=int(llm_cfg.get("max_tpm", 200000)),
        )
        self._genai_client: Any = None

        if self.provider == "gemini":
            if not self.api_key:
                raise RuntimeError(
                    f"Missing API key in environment variable '{self.api_key_env}'. "
                    f"Add `{self.api_key_env}=...` to your `.env` file."
                )
            from google import genai

            self._genai_client = genai.Client(api_key=self.api_key)
        elif self.provider == "openai_compat":
            if not self.base_url:
                self.base_url = "https://api.openai.com/v1"
        else:
            raise ValueError(
                f"Unsupported llm.provider '{self.provider}'. Use 'gemini' or 'openai_compat'."
            )

    def generate(
        self,
        messages: list[tuple[str, str]],
        *,
        model: str,
        thinking_level: str | None = None,
        max_retries: int = 5,
    ) -> LLMResult:
        """
        messages: list of (role, text) pairs where role is 'user' or 'model'.
        Includes RPM+TPM pacing and automatic exponential backoff on 429/5xx.
        """
        est_tokens = max(500, sum(len(t) for _, t in messages) // 4 + 1500)

        for attempt in range(max_retries + 1):
            self.pacer.acquire(est_tokens)
            try:
                if self.provider == "gemini":
                    res = self._call_gemini(messages, model=model, thinking_level=thinking_level)
                else:
                    res = self._call_openai_compat(messages, model=model)
                self.pacer.adjust_actual_tokens(est_tokens, res.total_tokens)
                return res
            except Exception as exc:
                err = str(exc)
                retryable = any(
                    k in err.upper()
                    for k in (
                        "429",
                        "RESOURCE_EXHAUSTED",
                        "RATE_LIMIT",
                        "QUOTA",
                        "500",
                        "502",
                        "503",
                        "504",
                        "UNAVAILABLE",
                        "OVERLOADED",
                        "TIMED OUT",
                    )
                )
                if retryable and attempt < max_retries:
                    backoff = min(65.0, (2**attempt) * 8.0) + random.uniform(0.5, 2.5)
                    print(
                        f"       [llm] Rate/transient error (attempt {attempt + 1}/{max_retries}), "
                        f"retrying in {backoff:.1f}s..."
                    )
                    time.sleep(backoff)
                    continue
                raise

        raise RuntimeError("LLM call exhausted retries.")

    def _call_gemini(
        self,
        messages: list[tuple[str, str]],
        *,
        model: str,
        thinking_level: str | None,
    ) -> LLMResult:
        from google.genai import types

        contents = [
            types.Content(
                role="model" if role in ("model", "assistant") else "user",
                parts=[types.Part.from_text(text=text)],
            )
            for role, text in messages
        ]

        gen_cfg = None
        if thinking_level:
            lvl_str = thinking_level.strip().upper()
            level_val = (
                getattr(types.ThinkingLevel, lvl_str, lvl_str)
                if hasattr(types, "ThinkingLevel")
                else lvl_str
            )
            gen_cfg = types.GenerateContentConfig(
                thinking_config=types.ThinkingConfig(thinking_level=level_val)
            )

        resp = self._genai_client.models.generate_content(
            model=model,
            contents=contents,
            config=gen_cfg,
        )
        text = (resp.text or "").strip()
        usage = getattr(resp, "usage_metadata", None)
        in_tok = int(getattr(usage, "prompt_token_count", 0) or 0)
        out_tok = int(getattr(usage, "candidates_token_count", 0) or 0)
        tot_tok = int(getattr(usage, "total_token_count", 0) or (in_tok + out_tok))
        return LLMResult(text=text, input_tokens=in_tok, output_tokens=out_tok, total_tokens=tot_tok)

    def _call_openai_compat(
        self, messages: list[tuple[str, str]], *, model: str
    ) -> LLMResult:
        payload = {
            "model": model,
            "messages": [
                {
                    "role": "assistant" if role in ("model", "assistant") else "user",
                    "content": text,
                }
                for role, text in messages
            ],
        }
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        req = urllib.request.Request(
            f"{self.base_url}/chat/completions",
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=180) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"HTTP {exc.code}: {body[:400]}") from exc

        text = data["choices"][0]["message"]["content"].strip()
        usage = data.get("usage") or {}
        in_tok = int(usage.get("prompt_tokens", 0))
        out_tok = int(usage.get("completion_tokens", 0))
        tot_tok = int(usage.get("total_tokens", in_tok + out_tok))
        return LLMResult(text=text, input_tokens=in_tok, output_tokens=out_tok, total_tokens=tot_tok)
