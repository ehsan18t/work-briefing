"""Google credentials whose access tokens come from the website's token broker.

The runner never holds a Google refresh token or the OAuth client secret. It sends its job key
to POST /api/job/google-token and receives a short-lived access token for its own user.
"""
from __future__ import annotations

import json
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any

from google.oauth2.credentials import Credentials


class BrokerError(RuntimeError):
    """Google needs reconnecting on the website, or the broker refused the job key."""


def fetch_token(api_url: str, job_key: str) -> dict[str, Any]:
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
