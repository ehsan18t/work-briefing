"""Single-run, single-transcript v1 facade to the authenticated hosted Worker.

Only the trusted launcher constructs this client from its installation origin, locally
prepared transcript and GitHub OIDC supplier. No workflow input chooses a URL or
authorization header. There is deliberately no legacy path or implicit retry. TLS
authenticates the Worker; the Worker must independently check every grant/receipt.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import re
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol

from jobs.ai_client import Accepted, Completed, Lease, Part, Receipt, Run, Work

_BASE = "/api/job/ai/v1/"
_RECIPE = "transcript.extract.legacy-yaml:v1"
_MAX_REQUEST = 16 * 1024
_MAX_RESPONSE = 256 * 1024
_MAX_REPLY = 32 * 1024
_SAFE = 2**53 - 1
# ECMAScript trim's WhiteSpace + LineTerminator set (TS validates these IDs).
_LABEL_SPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def _integer(n, maximum=_SAFE):
    return type(n) is int and 0 < n <= maximum


def _label(s):
    if type(s) is not str or not 0 < len(s) <= 512 or s.strip(_LABEL_SPACE) != s:
        return False
    if any(ord(c) < 32 or ord(c) == 127 for c in s):
        return False
    try:
        return len(s.encode("utf-16-le")) <= 1024
    except UnicodeError:
        return False


def _hex(s):
    return type(s) is str and len(s) == 64 and bool(re.fullmatch("[0-9a-f]{64}", s))


def _exact(d, keys):
    return type(d) is dict and d.keys() == set(keys)


def _same_work(d, w):
    # Never rely on loose dict equality (True equals 1, 0.0 equals 0).
    if not _exact(d, ("stage", "primary", "context")) or type(d["context"]) is not list or d["context"]:
        return False
    p = d["primary"]
    if not _exact(p, Part.__dataclass_fields__):
        return False
    parsed = Part(**p)
    return (d["stage"] == w.stage and _label(parsed.source_id) and _label(parsed.source_revision)
            and parsed.valid() and parsed == w.primary)


class _Unusable(ValueError):
    def __init__(self):
        super().__init__("hosted AI response unavailable")


def _unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise _Unusable()
    return result


def _bad_number(_):
    raise _Unusable()


class Post(Protocol):
    """Trusted implementation must perform exactly one HTTPS POST to the installation.

    It must enforce status/type/length before returning bytes and never expose body or
    headers in diagnostics. An injection point for local tests, not configurable by jobs.
    """
    def __call__(self, host: str, path: str, headers: dict, body: bytes, timeout: float) -> bytes: ...


def _https(host: str, path: str, headers: dict, body: bytes, timeout: float) -> bytes:
    # A fresh HTTP client has no cookies, environment proxy, redirect handler, or retry loop.
    conn = http.client.HTTPSConnection(host, timeout=timeout)
    conn.set_debuglevel(0)
    deadline = time.monotonic() + timeout
    try:
        conn.request("POST", path, body=body, headers=headers)
        response = conn.getresponse()
        types = response.headers.get_all("Content-Type") or []
        lengths = response.headers.get_all("Content-Length") or []
        enc = response.headers.get_all("Content-Encoding") or []
        if (response.status != 200 or len(types) != 1
                or not re.fullmatch(r'application/json(?:\s*;\s*charset=(?:"utf-8"|utf-8))?', types[0].strip(), re.I)
                or (enc and (len(enc) != 1 or enc[0].lower() != "identity")) or len(lengths) > 1
                or (lengths and (not re.fullmatch(r"[0-9]{1,8}", lengths[0]) or int(lengths[0]) > _MAX_RESPONSE))):
            raise _Unusable()
        payload = bytearray()
        while len(payload) <= _MAX_RESPONSE:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _Unusable()
            if conn.sock is not None:
                conn.sock.settimeout(remaining)
            chunk = response.read1(min(16384, _MAX_RESPONSE + 1 - len(payload)))
            if not chunk:
                break
            payload.extend(chunk)
        if len(payload) > _MAX_RESPONSE or (lengths and len(payload) != int(lengths[0])):
            raise _Unusable()
        return bytes(payload)
    finally:
        conn.close()


@dataclass(frozen=True, slots=True, repr=False)
class VerifiedRender:
    """Evidence from the exact authenticated response, never a substitute for a receipt read."""
    receipt: Receipt
    recipe: str
    message_sha256: str
    settings_version: int
    reply_sha256: str


class HostedTranscriptWorker:
    """One prepared unit per instance. Durable prevention of cross-process replay is Worker-owned."""
    def __init__(self, installation_origin: str, run: Run, work: Work, message_sha256: str,
                 settings_version: int, job_token: Callable[[], str], *,
                 post: Post = _https, now_ms: Callable[[], int] = lambda: time.time_ns() // 1_000_000):
        # No paths, subresource, credentials, non-default port, IP literal, or caller-selected route.
        if type(installation_origin) is not str or not re.fullmatch(
                r"https://(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?",
                installation_origin):
            raise ValueError("expected canonical deployment HTTPS origin")
        if not (type(run) is Run and _label(run.workspace_id) and _label(run.app_run_id)
                and type(work) is Work and work.valid() and work.stage == "transcript_extraction"
                and not work.context and work.primary.source_kind == "transcript"
                and work.primary.ordinal == 0 and work.primary.start_byte == 0
                and _label(work.primary.source_id) and _label(work.primary.source_revision)
                and _hex(message_sha256) and _integer(settings_version)
                and callable(job_token) and callable(post) and callable(now_ms)):
            raise ValueError("invalid hosted transcript configuration")
        self._host = installation_origin.removeprefix("https://")
        self._run, self._work = run, work
        self._message, self._version = message_sha256, settings_version
        self._token, self._post, self._now = job_token, post, now_ms
        self._lock = threading.Lock()
        self._claimed = self._executed = self._reconciled = False
        self._lease = self._cap = self._proof = None

    def _rpc(self, op, body, *, lease=None):
        envelope = dict(v=1, request_id=str(uuid.uuid4()), workspace_id=self._run.workspace_id,
                        app_run_id=self._run.app_run_id)
        raw = json.dumps({**envelope, **body}, ensure_ascii=False, separators=(",", ":")).encode()
        if len(raw) > _MAX_REQUEST:
            raise _Unusable()
        token = self._token()
        if (type(token) is not str or not 1 <= len(token) <= 16 * 1024
                or not re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", token)):
            raise _Unusable()
        headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json",
                   "Accept": "application/json", "Accept-Encoding": "identity", "Cache-Control": "no-store"}
        timeout = 15.0
        if lease is not None:
            if not self._active(lease):
                raise _Unusable()
            headers["X-Briefing-AI-Lease"] = self._cap
            timeout = min(timeout, (lease.expires_at_ms - self._now()) / 1000)
            if timeout <= 0:
                raise _Unusable()
        data = self._post(self._host, _BASE + op, headers, raw, timeout)
        if type(data) is not bytes or len(data) > _MAX_RESPONSE:
            raise _Unusable()
        d = json.loads(data.decode("utf-8"), object_pairs_hook=_unique, parse_constant=_bad_number)
        if (type(d) is not dict or type(d.get("v")) is not int
                or any(d.get(key) != value for key, value in envelope.items())):
            raise _Unusable()
        return {k: value for k, value in d.items() if k not in envelope}

    def claim(self, run):
        with self._lock:
            if self._claimed or type(run) is not Run or run != self._run:
                return None
            self._claimed = True
        try:
            d = self._rpc("claim", {})
            if (not _exact(d, ("kind", "claim_generation", "expires_at_ms", "lease_token"))
                    or d["kind"] != "claimed" or not _integer(d["claim_generation"]) or not _integer(d["expires_at_ms"])
                    or not 0 < d["expires_at_ms"] - self._now() <= 300_000
                    or type(d["lease_token"]) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{32,256}", d["lease_token"])):
                return None
            self._cap = d["lease_token"]
            self._lease = Lease(run, d["claim_generation"], d["expires_at_ms"])
            return self._lease
        except Exception:
            return None

    def _active(self, lease):
        return lease is self._lease and type(lease) is Lease and 0 < lease.expires_at_ms - self._now() <= 300_000

    def _receipt(self, d):
        if (not _exact(d, ("workspace_id", "app_run_id", "claim_generation", "attempt_id", "work"))
                or d["workspace_id"] != self._run.workspace_id or not _label(d["app_run_id"])
                or not _integer(d["claim_generation"]) or not _label(d["attempt_id"])
                or not _same_work(d["work"], self._work)):
            raise _Unusable()
        return Receipt(Run(self._run.workspace_id, d["app_run_id"]), d["claim_generation"], d["attempt_id"], self._work)

    def _render_proof(self, d, receipt):
        # The authoritative read must bind metadata not included in the Work ID:
        # title, profile, settings revision and the exact rendered prompt.
        if (not _exact(d, ("recipe", "message_sha256", "settings_version", "reply_sha256"))
                or d["recipe"] != _RECIPE or d["message_sha256"] != self._message
                or not _integer(d["settings_version"]) or d["settings_version"] != self._version
                or not _hex(d["reply_sha256"])):
            raise _Unusable()
        return VerifiedRender(receipt, **d)

    def execute(self, lease, request):
        try:
            with self._lock:
                if self._executed or not self._active(lease) or not _same_work(request, self._work):
                    return "held"
                self._executed = True
            d = self._rpc("execute", {"claim_generation": lease.claim_generation, "work": self._work.request()}, lease=lease)
            if not self._active(lease):
                return "held"
            if _exact(d, ("kind",)) and d["kind"] == "pending":
                return "pending"
            if _exact(d, ("kind", "receipt", "proof")) and d["kind"] == "completed":
                receipt = self._receipt(d["receipt"])
                self._render_proof(d["proof"], receipt)
                return Completed(receipt)
            if not _exact(d, ("kind", "receipt", "evidence", "reply", "proof")) or d["kind"] != "accepted":
                return "held"
            receipt, evidence, reply = self._receipt(d["receipt"]), d["evidence"], d["reply"]
            proof = self._render_proof(d["proof"], receipt)
            if (receipt.run != self._run or receipt.claim_generation != lease.claim_generation
                    or type(evidence) is not list or len(evidence) != 1 or not _exact(evidence[0], ("alias", "part"))
                    or evidence[0]["alias"] != "s1" or not _same_work(
                        {"stage": self._work.stage, "primary": evidence[0]["part"], "context": []}, self._work)
                    or type(reply) is not str or not 0 < len(reply.encode()) <= _MAX_REPLY
                    or proof.reply_sha256 != hashlib.sha256(reply.encode()).hexdigest()):
                return "held"
            self._proof = proof
            return Accepted(receipt, (("s1", self._work.primary),), reply)
        except Exception:
            return "held"

    def proof_for(self, receipt):
        """Used by the parity/checkpoint bridge; only proof for a locally accepted Worker envelope."""
        return self._proof if self._proof is not None and self._proof.receipt is receipt else None

    def transcript_proof_for(self, accepted):
        """Bridge to the guarded production recipe only after the Worker envelope was verified."""
        if type(accepted) is not Accepted or type(accepted.reply) is not str:
            return None
        p = self.proof_for(accepted.receipt)
        if p is None or hashlib.sha256(accepted.reply.encode()).hexdigest() != p.reply_sha256:
            return None
        from jobs.hosted_transcript import HostedTranscriptRenderProof

        return HostedTranscriptRenderProof(p.receipt, p.recipe, p.message_sha256, p.settings_version, p.reply_sha256)

    def reconcile(self, lease, receipt):
        try:
            with self._lock:
                if self._reconciled or not self._active(lease) or self.proof_for(receipt) is None:
                    return "held"
                self._reconciled = True
            d = self._rpc("reconcile", {"claim_generation": lease.claim_generation, "attempt_id": receipt.attempt_id},
                          lease=lease)
            if self._active(lease) and _exact(d, ("kind", "receipt", "proof")) and d["kind"] == "completed":
                independently_read = self._receipt(d["receipt"])
                if self._render_proof(d["proof"], independently_read) == self._proof:
                    return Completed(independently_read)
        except Exception:
            pass
        return "held"
