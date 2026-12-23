from __future__ import annotations

import json
import time
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone, tzinfo
from pathlib import Path
from typing import Any, Callable
from zoneinfo import ZoneInfo

STEPS = ("transcript", "briefing")
PROVIDERS = ("gemini", "openai_compat", "xai_responses")
SAFETY = 0.8


class ConfigError(ValueError):
    pass


class DailyLimitReached(RuntimeError):
    pass


@dataclass(frozen=True)
class ModelSpec:
    name: str
    provider: str
    api_key_env: str
    base_url: str
    id: str
    thinking: dict[str, str]
    rpm: int
    tpm: int
    rpd: int
    chunk_input: int
    chunk_output: int


def _positive(section: dict[str, Any], key: str, where: str) -> int:
    value = section.get(key)
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ConfigError(f"{where}.{key} must be a positive whole number.")
    return value


def load_model(config: dict[str, Any], name: str) -> ModelSpec:
    where = f"llm.models.{name}"
    raw = (config.get("llm", {}).get("models") or {}).get(name)
    if not isinstance(raw, dict):
        raise ConfigError(f"{where} is not defined in config.yaml.")
    provider = str(raw.get("provider", "gemini"))
    if provider not in PROVIDERS:
        raise ConfigError(f"{where}.provider must be one of {PROVIDERS}.")
    if not raw.get("id"):
        raise ConfigError(f"{where}.id is missing.")
    limits, chunk = raw.get("limits") or {}, raw.get("chunk") or {}
    spec = ModelSpec(
        name=name,
        provider=provider,
        api_key_env=str(raw.get("api_key_env") or ""),
        base_url=str(raw.get("base_url") or "").rstrip("/"),
        id=str(raw["id"]),
        thinking=dict(raw.get("thinking") or {}),
        rpm=_positive(limits, "rpm", f"{where}.limits"),
        tpm=_positive(limits, "tpm", f"{where}.limits"),
        rpd=_positive(limits, "rpd", f"{where}.limits"),
        chunk_input=_positive(chunk, "input_tokens", f"{where}.chunk"),
        chunk_output=_positive(chunk, "output_tokens", f"{where}.chunk"),
    )
    # A retry resends the prompt plus the failed reply in one call.
    if spec.chunk_input + spec.chunk_output > spec.tpm * SAFETY:
        raise ConfigError(
            f"{where}.chunk: input_tokens + output_tokens must stay under "
            f"{int(spec.tpm * SAFETY):,} (80% of tpm), or a retry could not be sent."
        )
    return spec


def load_profile(config: dict[str, Any], name: str | None = None) -> dict[str, ModelSpec]:
    llm = config.get("llm", {})
    name = name or str(llm.get("profile") or "")
    profile = (llm.get("profiles") or {}).get(name)
    if not isinstance(profile, dict):
        raise ConfigError(f"llm.profiles.{name} is not defined in config.yaml.")
    missing = [s for s in STEPS if not profile.get(s)]
    if missing:
        raise ConfigError(f"llm.profiles.{name} has no model for: {', '.join(missing)}.")
    return {step: load_model(config, str(profile[step])) for step in STEPS}


class Pacer:
    """Keeps one model under 80% of its per-minute limits, over a 62 second window."""

    WINDOW = 62.0

    def __init__(
        self,
        spec: ModelSpec,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ):
        self.max_requests = max(1, int(spec.rpm * SAFETY))
        self.max_tokens = int(spec.tpm * SAFETY)
        self.label = spec.name
        self._clock, self._sleep = clock, sleep
        self._events: deque[list[float]] = deque()

    def acquire(self, tokens: int) -> None:
        tokens = min(tokens, self.max_tokens)
        while True:
            now = self._clock()
            while self._events and self._events[0][0] <= now - self.WINDOW:
                self._events.popleft()
            used = sum(e[1] for e in self._events)
            fits = not self._events or used + tokens <= self.max_tokens
            if len(self._events) < self.max_requests and fits:
                self._events.append([now, tokens])
                return
            wait = max(0.5, self._events[0][0] + self.WINDOW - now + 0.1)
            print(f"       [{self.label}] Pacing {wait:.0f}s...")
            self._sleep(wait)

    def record_actual(self, tokens: int) -> None:
        if tokens > 0 and self._events:
            self._events[-1][1] = tokens


def _pacific() -> tzinfo:
    try:
        return ZoneInfo("America/Los_Angeles")
    except (KeyError, OSError):
        # Without tzdata: standard time resets an hour late in summer, never early.
        return timezone(timedelta(hours=-8))


class DailyCounter:
    """Requests per model and Pacific day. Outside workspace.db, which `undo` rolls back."""

    def __init__(self, path: str | Path, now: Callable[[], datetime] | None = None):
        self.path = Path(path)
        self._now = now or (lambda: datetime.now(timezone.utc))

    def _today(self) -> str:
        return self._now().astimezone(_pacific()).strftime("%Y-%m-%d")

    def _load(self) -> dict[str, int]:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except json.JSONDecodeError as exc:
            raise ConfigError(f"{self.path} is damaged. Delete it to restart the count.") from exc
        return data.get(self._today(), {})

    def used(self, spec: ModelSpec) -> int:
        return int(self._load().get(spec.id, 0))

    def left(self, spec: ModelSpec) -> int:
        return max(0, spec.rpd - self.used(spec))

    def add(self, spec: ModelSpec) -> None:
        if self.left(spec) <= 0:
            raise DailyLimitReached(
                f"{spec.name} has used its {spec.rpd} requests for today (resets midnight Pacific)."
            )
        day = self._load()
        day[spec.id] = int(day.get(spec.id, 0)) + 1
        self.path.write_text(json.dumps({self._today(): day}), encoding="utf-8")
