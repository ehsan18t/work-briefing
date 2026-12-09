"""A small client for Turso's HTTP protocol (Hrana over HTTP, /v2/pipeline).

Only the standard library is used, so the job has no database driver to keep compatible.
"""
from __future__ import annotations

import base64
import json
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any, Iterable, Sequence

Stmt = tuple[str, Sequence[Any]]
# Raises "integer overflow" when the condition is false, which aborts a guarded batch.
FAIL_UNLESS = "SELECT CASE WHEN ({cond}) THEN 1 ELSE abs(-9223372036854775808) END"


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


class DatabaseError(RuntimeError):
    pass


class GuardFailed(DatabaseError):
    """The run lost its claim, or Google was disconnected, so nothing was written."""


def encode(value: Any) -> dict[str, Any]:
    if value is None:
        return {"type": "null"}
    if isinstance(value, bool):
        return {"type": "integer", "value": str(int(value))}
    if isinstance(value, int):
        return {"type": "integer", "value": str(value)}
    if isinstance(value, float):
        return {"type": "float", "value": value}
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {"type": "blob", "base64": base64.b64encode(bytes(value)).decode().rstrip("=")}
    return {"type": "text", "value": str(value)}


def decode(cell: dict[str, Any]) -> Any:
    kind = cell.get("type")
    if kind == "null":
        return None
    if kind == "integer":
        return int(cell["value"])
    if kind == "float":
        return float(cell["value"])
    if kind == "blob":
        raw = cell.get("base64", "")
        return base64.b64decode(raw + "=" * (-len(raw) % 4))
    return cell.get("value")


def http_url(url: str) -> str:
    url = url.strip().rstrip("/")
    if url.startswith("libsql://"):
        url = "https://" + url.removeprefix("libsql://")
    if not url.startswith("https://"):
        raise DatabaseError("The database URL must start with libsql:// or https://.")
    return url


class Hrana:
    def __init__(self, url: str, token: str, *, timeout: float = 60.0):
        self.endpoint = http_url(url) + "/v2/pipeline"
        self.token = token.strip()
        self.timeout = timeout

    def _post(self, requests: list[dict[str, Any]]) -> list[dict[str, Any]]:
        body = json.dumps({"requests": [*requests, {"type": "close"}]}).encode()
        for attempt in range(4):
            req = urllib.request.Request(
                self.endpoint, data=body, method="POST",
                headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
            )
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    return json.loads(resp.read())["results"][: len(requests)]
            except urllib.error.HTTPError as exc:
                if exc.code in (429, 500, 502, 503, 504) and attempt < 3:
                    time.sleep(2 ** attempt)
                    continue
                # The body can quote SQL; only the status is safe to show.
                raise DatabaseError(f"database HTTP {exc.code}") from None
            except (urllib.error.URLError, TimeoutError) as exc:
                if attempt < 3:
                    time.sleep(2 ** attempt)
                    continue
                raise DatabaseError(f"database unreachable ({type(exc).__name__})") from None
        raise DatabaseError("database retries exhausted")

    @staticmethod
    def _stmt(sql: str, args: Sequence[Any] = ()) -> dict[str, Any]:
        return {"sql": sql, "args": [encode(a) for a in args]}

    @staticmethod
    def _rows(result: dict[str, Any]) -> list[dict[str, Any]]:
        cols = [c.get("name") or "" for c in result.get("cols", [])]
        return [dict(zip(cols, (decode(c) for c in row))) for row in result.get("rows", [])]

    def execute(self, sql: str, args: Sequence[Any] = ()) -> list[dict[str, Any]]:
        return self.many([(sql, args)])[0]

    def many(self, stmts: Iterable[Stmt]) -> list[list[dict[str, Any]]]:
        """Runs statements in order, without a transaction. Any error raises."""
        requests = [{"type": "execute", "stmt": self._stmt(s, a)} for s, a in stmts]
        out = []
        for res in self._post(requests):
            if res.get("type") == "error":
                raise DatabaseError(res["error"].get("message", "statement failed"))
            out.append(self._rows(res["response"]["result"]))
        return out

    def transaction(self, stmts: Sequence[Stmt], guard: str | None = None, guard_args: Sequence[Any] = ()) -> list[list[dict[str, Any]]]:
        """All statements or none. With a guard, the batch aborts unless the condition holds."""
        steps: list[dict[str, Any]] = [{"stmt": {"sql": "BEGIN IMMEDIATE"}}]
        body = list(stmts)
        if guard:
            body.insert(0, (FAIL_UNLESS.format(cond=guard), guard_args))
        for sql, args in body:
            steps.append({"stmt": self._stmt(sql, args), "condition": {"type": "ok", "step": len(steps) - 1}})
        last = len(steps) - 1
        steps.append({"stmt": {"sql": "COMMIT"}, "condition": {"type": "ok", "step": last}})
        steps.append({"stmt": {"sql": "ROLLBACK"}, "condition": {"type": "not", "cond": {"type": "ok", "step": last + 1}}})
        res = self._post([{"type": "batch", "batch": {"steps": steps}}])[0]
        if res.get("type") == "error":
            raise DatabaseError(res["error"].get("message", "batch failed"))
        result = res["response"]["result"]
        errors = result.get("step_errors") or []
        failed = next((e for e in errors if e), None)
        if failed:
            if guard and len(errors) > 1 and errors[1]:
                raise GuardFailed("the run's claim or Google connection changed")
            raise DatabaseError(failed.get("message", "batch failed"))
        offset = 2 if guard else 1
        return [self._rows(r) if r else [] for r in result["step_results"][offset:offset + len(stmts)]]
