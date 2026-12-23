"""Google credentials whose access tokens come from the website's token broker.

The runner never holds a Google refresh token or the OAuth client secret. It sends its job key
to POST /api/job/google-token and receives a short-lived access token for its own user.
"""
from __future__ import annotations

import ipaddress
import json
import re
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable

from google.oauth2.credentials import Credentials


class BrokerError(RuntimeError):
    """Google needs reconnecting on the website, or the broker refused the job key."""


def _valid_origin(url: str) -> bool:
    # Match the whole setting before urllib can silently strip whitespace or delimiters.
    match = re.fullmatch(
        r"https://([a-z0-9.-]+|\[[0-9a-f:.]+\])(?::([0-9]{1,5}))?/?", url, re.ASCII | re.I
    )
    if not match:
        return False
    host, port = match.groups()
    if port is not None and not 1 <= int(port) <= 65535:
        return False
    if host.startswith("[") or re.fullmatch(r"[0-9.]+", host):
        try:
            if host.startswith("["):
                ipaddress.IPv6Address(host[1:-1])
            else:
                ipaddress.IPv4Address(host)
        except ValueError:
            return False
        return True
    host = host.removesuffix(".")
    return len(host) <= 253 and all(
        re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label)
        for label in host.split(".")
    )


def fetch_token(api_url: str, job_key: str) -> dict[str, Any]:
    if not _valid_origin(api_url):
        raise BrokerError("Set BRIEFING_API_URL to the HTTPS site origin, e.g. https://briefing.example")
    req = urllib.request.Request(
        api_url.rstrip("/") + "/api/job/google-token",
        data=b"{}",
        method="POST",
        headers={
            "Authorization": f"Bearer {job_key}",
            "Content-Type": "application/json",
            "User-Agent": "work-briefing-job",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        try:
            code = json.loads(exc.read()).get("error", "")
        except (ValueError, AttributeError):
            code = ""
        if exc.code == 401:
            raise BrokerError("job key refused: update BRIEFING_JOB_KEY") from None
        if code == "needs_reconnection":
            raise BrokerError("Google needs reconnecting on the website") from None
        raise BrokerError(f"token broker HTTP {exc.code}") from None
    except urllib.error.URLError as exc:
        raise BrokerError(f"token broker unreachable ({type(exc).__name__})") from None


class Broker:
    """Remembers the connection generation of the first token, for the write-back guard."""

    def __init__(self, api_url: str, job_key: str):
        self.api_url = api_url
        self.job_key = job_key
        self.generation: int | None = None

    def credentials(self) -> Credentials:
        def refresh(_request: Any, scopes: Any = None) -> tuple[str, datetime]:
            data = fetch_token(self.api_url, self.job_key)
            gen = int(data["generation"])
            if self.generation is not None and gen != self.generation:
                raise BrokerError("Google was reconnected during the run")
            self.generation = gen
            expiry = datetime.fromtimestamp(int(data["expires_at"]), tz=timezone.utc).replace(tzinfo=None)
            return str(data["access_token"]), expiry

        return Credentials(token=None, refresh_handler=refresh)


def fetch_ai_routes(api_url: str, job_key: str, context: str = "interactive") -> dict[str, Any] | None:
    """Fetches the user's assigned AI preset routes for interactive/morning refresh jobs.

    Returns None on HTTP 404 (older Worker without the route broker).
    """
    if not _valid_origin(api_url):
        raise BrokerError("Set BRIEFING_API_URL to the HTTPS site origin, e.g. https://briefing.example")
    req = urllib.request.Request(
        api_url.rstrip("/") + "/api/job/ai-routes",
        data=json.dumps({"context": context}).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": f"Bearer {job_key}",
            "Content-Type": "application/json",
            "User-Agent": "work-briefing-job",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            exc.close()
            return None
        try:
            code = json.loads(exc.read()).get("error", "")
        except (ValueError, AttributeError):
            code = ""
        finally:
            exc.close()
        if exc.code == 401:
            raise BrokerError("job key refused: update BRIEFING_JOB_KEY") from None
        if code == "ai_key_unavailable":
            raise BrokerError("PROVIDER_CREDENTIALS_ENCRYPTION_KEY is unavailable on the website") from None
        raise BrokerError(f"AI route broker HTTP {exc.code}") from None
    except urllib.error.URLError as exc:
        raise BrokerError(f"AI route broker unreachable ({type(exc).__name__})") from None


def _route_spec(route: dict[str, Any]) -> Any:
    from core.models import ModelSpec

    provider = str(route.get("provider") or "")
    protocol = str(route.get("protocol") or "")
    model = str(route.get("model") or "")
    name = str(route.get("name") or model or provider)
    account_id = str(route.get("account_id") or "")

    if provider == "gemini" and protocol == "generate_content":
        return ModelSpec(name, "gemini", "", "", model, {}, 15, 250_000, 500, 90_000, 30_000)
    if provider == "gemini" and protocol == "chat_completions":
        return ModelSpec(
            name, "openai_compat", "", "https://generativelanguage.googleapis.com/v1beta/openai",
            model, {}, 15, 250_000, 500, 90_000, 30_000,
        )
    if provider == "opencode_console" and protocol == "chat_completions":
        return ModelSpec(
            name, "openai_compat", "", "https://opencode.ai/inference/openai/v1",
            model, {}, 30, 250_000, 2_000, 60_000, 16_000,
        )
    if provider == "deepseek" and protocol == "chat_completions":
        return ModelSpec(
            name, "openai_compat", "", "https://api.deepseek.com",
            model, {}, 30, 250_000, 2_000, 60_000, 16_000,
        )
    if provider == "cloudflare" and protocol == "chat_completions" and re.fullmatch(r"[0-9a-f]{32}", account_id):
        return ModelSpec(
            name, "openai_compat", "", f"https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1",
            model, {}, 30, 100_000, 1_000, 16_000, 4_096,
        )
    if provider == "xai" and protocol == "responses":
        return ModelSpec(
            name, "xai_responses", "", "https://api.grok.com/v1",
            model, {}, 30, 250_000, 1_000, 60_000, 16_000,
        )
    return None


def build_stage_client(
    stage_cfg: dict[str, Any] | None,
    counter: Any,
    *,
    register_secret: Callable[[str], None] | None = None,
    exhausted: set[tuple[str, str]] | None = None,
) -> Any:
    """Builds a FallbackLLMClient for one assigned preset stage, or None if unassigned."""
    if not isinstance(stage_cfg, dict):
        return None
    raw_routes = stage_cfg.get("routes")
    if not isinstance(raw_routes, list) or not raw_routes:
        return None
    from core.llm import FallbackLLMClient, LLMClient

    clients = []
    for route in raw_routes:
        if not isinstance(route, dict):
            continue
        api_key = str(route.get("api_key") or "").strip()
        if api_key and register_secret is not None:
            register_secret(api_key)
        spec = _route_spec(route)
        if spec is None or not api_key:
            continue
        clients.append(LLMClient(spec, counter, api_key=api_key))
    if not clients:
        return None
    return FallbackLLMClient(
        clients,
        preset_name=str(stage_cfg.get("preset_name") or ""),
        counter=counter,
        exhausted=exhausted,
    )
