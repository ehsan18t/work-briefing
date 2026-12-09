from __future__ import annotations

import urllib.parse
import urllib.request


class _SameHostRedirects(urllib.request.HTTPRedirectHandler):
    """Follows a redirect only within the same scheme and host, so credentials stay there."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        old, new = urllib.parse.urlsplit(req.full_url), urllib.parse.urlsplit(newurl)
        if (old.scheme, old.netloc) != (new.scheme, new.netloc):
            return None  # urllib then raises HTTPError for the redirect itself.
        return super().redirect_request(req, fp, code, msg, headers, newurl)


SAME_HOST = urllib.request.build_opener(_SameHostRedirects())

import random
import time
from collections import deque
from typing import Any, Callable

from googleapiclient.errors import HttpError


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


def execute_with_retry(
    request_fn: Callable[[], Any],
    *,
    pacer: QuotaPacer | None = None,
    cost: int = 1,
    label: str = "api",
    max_retries: int = 5,
) -> Any:
    """
    Executes a Google API call with optional pacing + truncated exponential backoff
    on HTTP 429, 403 rate/quota limits, and 5xx transient server errors.
    """
    for attempt in range(max_retries + 1):
        if pacer is not None:
            pacer.acquire(cost)
        try:
            return request_fn()
        except HttpError as exc:
            status = getattr(exc.resp, "status", None)
            err_text = str(exc)
            is_rate_limit = status == 429 or (
                status == 403
                and any(
                    k in err_text
                    for k in (
                        "rateLimitExceeded",
                        "userRateLimitExceeded",
                        "Quota exceeded",
                        "Resource has been exhausted",
                    )
                )
            )
            is_transient = status in (500, 502, 503, 504)

            if (is_rate_limit or is_transient) and attempt < max_retries:
                backoff = min(65.0, (2**attempt) * 5.0) + random.uniform(0.5, 2.0)
                print(
                    f"       [{label}] HTTP {status} rate/transient limit "
                    f"(attempt {attempt + 1}/{max_retries}), retrying in {backoff:.1f}s..."
                )
                time.sleep(backoff)
                continue
            raise
        except (TimeoutError, ConnectionError) as exc:
            if attempt >= max_retries:
                raise
            backoff = min(65.0, (2**attempt) * 5.0) + random.uniform(0.5, 2.0)
            print(f"       [{label}] Network error ({exc}), retrying in {backoff:.1f}s...")
            time.sleep(backoff)
