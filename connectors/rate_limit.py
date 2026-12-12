from __future__ import annotations

import json
import random
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from http.client import IncompleteRead
from typing import Any, Callable

from google.auth.exceptions import TransportError
from googleapiclient.errors import HttpError
from httplib2 import ServerNotFoundError
from requests import exceptions as request_errors
from urllib3 import exceptions as pool_errors


class _SameHostRedirects(urllib.request.HTTPRedirectHandler):
    """Follows a redirect only within the same scheme and host, so credentials stay there."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        old, new = urllib.parse.urlsplit(req.full_url), urllib.parse.urlsplit(newurl)
        if (old.scheme, old.netloc) != (new.scheme, new.netloc):
            return None  # urllib then raises HTTPError for the redirect itself.
        return super().redirect_request(req, fp, code, msg, headers, newurl)


SAME_HOST = urllib.request.build_opener(_SameHostRedirects())


class QuotaPacer:
    """
    Reusable rolling 62-second token-bucket pacer.
    Works for quota-unit APIs (Gmail/Drive) and request-count APIs (Docs/Chat/Calendar).
    """

    def __init__(
        self,
        max_units_per_min: int,
        *,
        min_interval_sec: float = 0.05,
        label: str = "api",
    ):
        self.max_units_per_min = max_units_per_min
        self.window_sec = 62.0
        self.min_interval_sec = min_interval_sec
        self.label = label
        self._events: deque[tuple[float, int]] = deque()
        self._units_in_window = 0
        self._last_call = 0.0

    def _prune(self, now: float) -> None:
        cutoff = now - self.window_sec
        while self._events and self._events[0][0] <= cutoff:
            _, units = self._events.popleft()
            self._units_in_window -= units

    def acquire(self, cost: int = 1) -> None:
        while True:
            now = time.monotonic()
            self._prune(now)

            if not self._events or self._units_in_window + cost <= self.max_units_per_min:
                gap = self.min_interval_sec - (now - self._last_call)
                if gap > 0:
                    time.sleep(gap)
                ts = time.monotonic()
                self._events.append((ts, cost))
                self._units_in_window += cost
                self._last_call = ts
                return

            oldest_ts = self._events[0][0]
            wait_sec = max(0.5, (oldest_ts + self.window_sec) - now + 0.3)
            print(
                f"       [{self.label}] Quota pacer waiting {wait_sec:.1f}s "
                f"({self._units_in_window}/{self.max_units_per_min} used in window)..."
            )
            time.sleep(wait_sec)


class GoogleReadIncomplete(RuntimeError):
    """A known temporary failure exhausted the read budget, not a permanent denial."""


_QUOTA_REASONS = {
    "ratelimitexceeded", "userratelimitexceeded", "sharingratelimitexceeded",
    "quotaexceeded", "resourcequotaexceeded", "downloadquotaexceeded", "dailylimitexceeded", "resourceexhausted",
}


def _quota_403(exc: HttpError) -> bool:
    try:
        body = json.loads(exc.content)
    except (ValueError, UnicodeDecodeError):
        body = {}
    if isinstance(body, list) and body:
        body = body[0]
    error = body.get("error") if isinstance(body, dict) else None
    message = exc.reason
    if isinstance(error, dict):
        reasons: set[str] = set()
        for field in ("errors", "details"):
            entries = error.get(field)
            if isinstance(entries, list):
                reasons.update(
                    entry["reason"].replace("_", "").lower()
                    for entry in entries if isinstance(entry, dict) and isinstance(entry.get("reason"), str)
                )
        if reasons & {"forbidden", "permissiondenied", "insufficientpermissions", "insufficientfilepermissions",
                      "accessdenied", "autherror", "accessnotconfigured"}:
            return False
        if error.get("status") == "RESOURCE_EXHAUSTED":
            return True
        if reasons:
            return bool(reasons & _QUOTA_REASONS)
        message = error.get("message") or message
    elif not error:
        message = exc.content.decode("utf-8", errors="replace") or message
    # Legacy responses can contain only a message. Never infer quota from the request URI,
    # or override an explicit permission reason with incidental words in that message.
    text = str(message).lower()
    return any(hint in text for hint in (
        "ratelimitexceeded", "rate limit exceeded", "quota exceeded", "resource has been exhausted",
    ))


def temporary_read_failure(exc: BaseException) -> bool:
    """Only retry interrupted urllib reads, not incidental context or error text."""
    seen: set[int] = set()
    while isinstance(exc, urllib.error.URLError):
        if isinstance(exc, urllib.error.HTTPError) or id(exc) in seen:
            return False
        seen.add(id(exc))
        cause = exc.reason if isinstance(exc.reason, BaseException) else exc.__cause__
        if cause is None:
            return False
        exc = cause
    if isinstance(exc, socket.gaierror):
        return exc.errno == socket.EAI_AGAIN
    return isinstance(exc, (TimeoutError, ConnectionError, IncompleteRead))


def _temporary_transport(exc: BaseException) -> bool:
    """Only unwrap known transports. A name lookup failure isn't always temporary."""
    seen: set[int] = set()
    while id(exc) not in seen:
        seen.add(id(exc))
        if isinstance(exc, socket.gaierror):
            return exc.errno == socket.EAI_AGAIN
        if isinstance(exc, (TimeoutError, ConnectionError, request_errors.Timeout, pool_errors.ReadTimeoutError)):
            return True
        if isinstance(exc, (urllib.error.HTTPError, request_errors.SSLError, request_errors.ProxyError)):
            return False
        if not isinstance(exc, (TransportError, ServerNotFoundError, urllib.error.URLError,
                                request_errors.ConnectionError, pool_errors.MaxRetryError, pool_errors.NewConnectionError)):
            return False
        # httplib2 wraps gaierror using implicit exception chaining; google-auth and urllib
        # also accept the original exception as an argument/reason.
        nested = exc.__cause__
        if nested is None:
            original = getattr(exc, "reason", None) or (exc.args[0] if exc.args else None)
            nested = original if isinstance(original, BaseException) else None
        if nested is None and not exc.__suppress_context__:
            nested = exc.__context__
        if nested is None:
            return False
        exc = nested
    return False


def execute_with_retry(
    request_fn: Callable[[], Any],
    *,
    pacer: QuotaPacer | None = None,
    cost: int = 1,
    label: str = "api",
    max_retries: int = 5,
) -> Any:
    """Pace every attempt. Preserve the temporary/permanent distinction through exhaustion."""
    for attempt in range(max_retries + 1):
        if pacer is not None:
            pacer.acquire(cost)
        try:
            return request_fn()
        except Exception as exc:
            if isinstance(exc, HttpError):
                status = exc.status_code
                if status == 429 or (status == 403 and _quota_403(exc)):
                    reason = "Google API quota exhausted"
                elif status in (500, 502, 503, 504):
                    reason = f"Google service unavailable (HTTP {status})"
                else:
                    raise
            elif _temporary_transport(exc):
                reason = "Temporary Google transport failure"
            else:
                raise

            if attempt == max_retries:
                raise GoogleReadIncomplete(reason) from exc
            backoff = min(65.0, (2**attempt) * 5.0) + random.uniform(0.5, 2.0)
            print(f"       [{label}] {reason} (attempt {attempt + 1}/{max_retries}), retrying in {backoff:.1f}s...")
            time.sleep(backoff)
