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
from typing import Any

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
