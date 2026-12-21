"""Sterile v1 launcher. Never import collectors, workspace DBs or provider clients."""
from __future__ import annotations

import http.client
import json
import os
import re
import time
import uuid
from urllib.parse import quote, urlsplit

from jobs.ai_client import Accepted, Completed, Part, Run, Work
from jobs.ai_http_client import HostedTranscriptWorker, _https

# Installation metadata is part of the approved immutable release; no dispatch/variable may replace it.
ORIGIN = "https://work-briefing.ahsan-khan.workers.dev"
AUDIENCE = ORIGIN + "/ai/runner"
BOOTSTRAP = "/api/job/ai/v1/prepare"
RECIPE = "transcript.extract.legacy-yaml:v1"
_UUID = re.compile(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}")
_TOKEN = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")


def _unique(items):
    obj = dict(items)
    if len(obj) != len(items):
        raise ValueError("ambiguous response")
    return obj


def _jwt(raw):
    if not isinstance(raw, bytes) or len(raw) > 20_000:
        raise ValueError("token unavailable")
    d = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
    if (not isinstance(d, dict) or not isinstance(d.get("value"), str)
            or len(d["value"]) > 16_384 or not _TOKEN.fullmatch(d["value"])):
        raise ValueError("token unavailable")
    return d["value"]


def _oidc_get(host, target, token):
    # One request to GitHub only. Never follow redirects, proxy through the environment or log errors.
    conn = http.client.HTTPSConnection(host, timeout=5)
    conn.set_debuglevel(0)
    try:
        end = time.monotonic() + 5
        conn.request("GET", target, headers={"Authorization": "Bearer " + token,
                     "Accept": "application/json", "Accept-Encoding": "identity"})
        r = conn.getresponse()
        if r.status != 200 or r.getheader("Content-Encoding", "identity").lower() != "identity":
            raise ValueError("token unavailable")
        buf = bytearray()
        while len(buf) <= 20_000:
            left = end - time.monotonic()
            if left <= 0:
                break
            if conn.sock is not None:
                conn.sock.settimeout(left)
            data = r.read1(min(8192, 20_001 - len(buf)))
            if not data:
                return bytes(buf)
            buf.extend(data)
        raise ValueError("token unavailable")
    finally:
        conn.close()


def oidc_supplier(env, get=_oidc_get):
    url, token = env.get("ACTIONS_ID_TOKEN_REQUEST_URL", ""), env.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "")
    if not (isinstance(url, str) and url.isascii() and len(url) <= 4096
            and all(32 < ord(c) < 127 for c in url)
            and isinstance(token, str) and 1 <= len(token) <= 16_384
            and re.fullmatch(r"[A-Za-z0-9._~+/=-]+", token)):
        raise ValueError("job identity unavailable")
    u = urlsplit(url)
    if (u.scheme != "https" or not re.fullmatch(r"(?:[a-z0-9-]+\.)+actions\.githubusercontent\.com", u.netloc)
            or u.fragment or not re.fullmatch(r"/(?:[A-Za-z0-9_-]+/)+idtoken", u.path, re.I)
            or not re.fullmatch(r"api-version=[0-9]+\.[0-9]+(?:-preview\.[0-9]+)?", u.query)):
        raise ValueError("job identity unavailable")
    target = u.path + "?" + u.query + "&audience=" + quote(AUDIENCE, safe="")
    return lambda: _jwt(get(u.netloc, target, token))


def run_one(run_id, token, post=_https, *, now_ms=None):
    if not isinstance(run_id, str) or not _UUID.fullmatch(run_id):
        return "held"
    try:
        request = dict(v=1, request_id=str(uuid.uuid4()), app_run_id=run_id)
        bearer = token()
        if not isinstance(bearer, str) or len(bearer) > 16_384 or not _TOKEN.fullmatch(bearer):
            return "held"
        headers = {"Authorization": "Bearer " + bearer, "Content-Type": "application/json",
                   "Accept": "application/json", "Cache-Control": "no-store", "Accept-Encoding": "identity"}
        raw = post(ORIGIN.removeprefix("https://"), BOOTSTRAP, headers, json.dumps(request).encode(), 10)
        if not isinstance(raw, bytes) or len(raw) > 16_384:
            return "held"
        reply = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
        if (not isinstance(reply, dict) or type(reply.get("v")) is not int
                or any(reply.get(k) != v for k, v in request.items())):
            return "held"
        if reply.keys() == request.keys() | {"kind"}:
            return "pending" if reply["kind"] == "pending" else "held"
        if (reply.keys() != request.keys() | {"kind", "workspace_id", "work", "recipe", "message_sha256", "settings_version"}
                or reply["kind"] != "prepared" or reply["recipe"] != RECIPE):
            return "held"
        w = reply["work"]
        if type(w) is not dict or w.keys() != {"stage", "primary", "context"} or w["context"] != []:
            return "held"
        work = Work(w["stage"], Part(**w["primary"]))
        run = Run(reply["workspace_id"], run_id)
        worker = HostedTranscriptWorker(ORIGIN, run, work, reply["message_sha256"], reply["settings_version"],
                                        token, post=post, **({} if now_ms is None else {"now_ms": now_ms}))
        lease = worker.claim(run)
        if lease is None:
            return "held"
        result = worker.execute(lease, work.request())
        if isinstance(result, Accepted):
            # Only Worker can apply a signed checkpoint. Reconcile once with the exact attempt
            # identity, never an echoed reply. Accepted without independently committed proof holds.
            result = worker.reconcile(lease, result.receipt)
        return "complete" if isinstance(result, Completed) else "pending" if result == "pending" else "held"
    except Exception:
        return "held"


def main():
    try:
        status = run_one(os.environ.get("WB_RUN_ID"), oidc_supplier(os.environ))
    except Exception:
        status = "held"
    print("hosted transcript: " + status)
    return 0 if status == "complete" else 1
