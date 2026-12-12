from __future__ import annotations

import base64
import hashlib
import json
import os
import random
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.client import IncompleteRead
from typing import Any

from connectors.rate_limit import SAME_HOST, QuotaPacer, temporary_read_failure
from core import about, jira_identity, localtime
from core.db import WorkspaceDB

try:
    from dotenv import load_dotenv
except ImportError:
    load_dotenv = None

MAX_EXTRA_TICKETS = 300


def _jira_request(
    url: str,
    email: str,
    api_token: str,
    body: dict[str, Any] | None,
    pacer: QuotaPacer,
    max_retries: int = 4,
) -> dict[str, Any]:
    basic = base64.b64encode(f"{email}:{api_token}".encode("utf-8")).decode("ascii")
    headers = {
        "Authorization": f"Basic {basic}",
        "Accept": "application/json",
        "Content-Type": "application/json",
    }
    encoded = json.dumps(body).encode("utf-8") if body is not None else None
    method = "POST" if body is not None else "GET"

    for attempt in range(max_retries + 1):
        pacer.acquire(1)
        req = urllib.request.Request(url, data=encoded, headers=headers, method=method)
        try:
            with SAME_HOST.open(req, timeout=30) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                if exc.code not in (429, 500, 502, 503, 504) or attempt == max_retries:
                    body = exc.read().decode("utf-8", errors="replace")
                    raise RuntimeError(f"Jira HTTP {exc.code}: {body[:300]}") from exc
            reason = f"HTTP {exc.code}"
        except (OSError, IncompleteRead) as exc:
            if attempt == max_retries or not temporary_read_failure(exc):
                raise
            reason = "Temporary read failure"
        wait = min(60.0, (2**attempt) * 5.0) + random.uniform(0.5, 2.0)
        print(f"       [jira] {reason}, retrying in {wait:.1f}s...")
        time.sleep(wait)

    raise RuntimeError("Jira request exhausted retries.")


def _to_utc(value: str | None) -> str | None:
    if not value:
        return None
    dt = jira_identity.event_time(value)
    if dt is None:
        raise ValueError("Jira timestamps must include an offset")
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _sync_jira_target(
    db: WorkspaceDB,
    *,
    base_url: str,
    email: str,
    api_token: str,
    proj_keys: list[str],
    lookback_days: int,
    project_override: str = "",
    identities: jira_identity.Issues | None = None,
    scoped: bool | None = None,
) -> dict[str, Any]:
    site = jira_identity.origin(base_url)
    if not site:
        raise ValueError("Jira Cloud requires an HTTPS site")
    if identities is None:
        config = {"jira": {"targets": [{"base_url": site, "project_keys": proj_keys}]}}
        identities = jira_identity.Issues(db, config)
        identities.remember_competition(db)
        scoped = jira_identity.scoped_format(db, config)
        if scoped:
            identities.quarantine(db)
        else:
            identities.check_legacy_write()
    proj_clause = ", ".join(f'"{k}"' for k in proj_keys)
    jql = (
        f"project IN ({proj_clause}) "
        f"AND (updated >= -{lookback_days}d OR statusCategory != Done) "
        f"ORDER BY updated DESC"
    )

    pacer = QuotaPacer(120, min_interval_sec=0.1, label="jira")
    search_url = f"{base_url}/rest/api/3/search/jql"
    fields = [
        "summary",
        "status",
        "assignee",
        "reporter",
        "priority",
        "issuetype",
        "updated",
        "created",
        "duedate",
        "project",
        "description",
        "parent",
    ]

    stats: dict[str, Any] = {"inserted": 0, "updated": 0, "unchanged": 0, "complete": True}
    try:
        # Match on accountId: a first-name alias is a substring of coworkers' names.
        my_id = _jira_request(
            f"{base_url}/rest/api/3/myself", email, api_token, None, pacer
        )["accountId"]
    except Exception as exc:
        print(f"       [jira] ERROR reading your Jira account ({base_url}): {exc}")
        stats["complete"] = False
        return stats
    next_token: str | None = None
    now_iso = datetime.now(timezone.utc).replace(microsecond=0).isoformat()

    def store(issue: dict[str, Any]) -> None:
        key = str(issue.get("key", "")).upper()
        f = issue.get("fields") or {}
        status_obj = f.get("status") or {}
        status_name = status_obj.get("name", "Unknown")
        status_cat = (status_obj.get("statusCategory") or {}).get("name", "Unknown")
        assignee = f.get("assignee")
        reporter = f.get("reporter")
        proj_key = (f.get("project") or {}).get("key", key.split("-")[0])
        updated = _to_utc(f.get("updated")) or now_iso

        mine = (assignee or {}).get("accountId") == my_id
        reported_by_me = (reporter or {}).get("accountId") == my_id
        url = jira_identity.issue_ref(site, key) if scoped else f"{base_url}/browse/{key}"
        ref = url if scoped else key
        source_key = f"jira:{ref}"
        payload: dict[str, Any] = {
            "key": key,
            "project": project_override or proj_key,
            "mine": mine,
            "reported_by_me": reported_by_me,
            "summary": f.get("summary", ""),
            "issue_type": (f.get("issuetype") or {}).get("name", "Task"),
            "status": status_name,
            "status_category": status_cat,
            "priority": (f.get("priority") or {}).get("name", "Medium"),
            "assignee": (assignee or {}).get("displayName") or "Unassigned",
            "reporter": (reporter or {}).get("displayName") or "",
            "due": f.get("duedate"),
            "url": url,
            "updated": localtime.local_stamp(updated),
            "created": f.get("created") or "",  # Filing proof needs the event time, not the latest update.
        }

        fingerprint = json.dumps(
            {k: v for k, v in payload.items() if k != "updated"}, sort_keys=True
        )
        mod_hash = hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]

        # Preserve the historical bytes at their original source key, but stop
        # pre-namespace readers (including saved review manifests) using a
        # superseded bare row. Do this before exposing the new observation.
        if scoped and key in identities.legacy:
            with db.connect() as conn:
                conn.execute("UPDATE raw_items SET source_type=? WHERE source_key=? AND source_type='jira'",
                             (jira_identity.HISTORY, f"jira:{key}"))
        res = db.upsert_raw_item(
            source_key=source_key,
            source_type=jira_identity.SCOPED if scoped else "jira",
            thread_id=ref,
            container=proj_key,
            item_timestamp=updated,
            modified_token=mod_hash,
            payload=payload,
            mark_unprocessed=False,
        )
        stats[res] += 1
        parent = (f.get("parent") or {}).get("fields") or {}
        about.save(db, ref, about.adf_text(f.get("description")), parent.get("summary") or "")

    while True:
        body: dict[str, Any] = {
            "jql": jql,
            "fields": fields,
            "maxResults": 100,
        }
        if next_token:
            body["nextPageToken"] = next_token

        try:
            resp = _jira_request(search_url, email, api_token, body, pacer)
        except Exception as exc:
            print(f"       [jira] ERROR querying Jira ({base_url}): {exc}")
            stats["complete"] = False
            break

        for issue in resp.get("issues") or []:
            store(issue)

        if resp.get("isLast") or not resp.get("nextPageToken"):
            break
        next_token = resp["nextPageToken"]

    missing = about.unknown_tickets(db, proj_keys, site, identities, scoped=bool(scoped))[:MAX_EXTRA_TICKETS]
    for start in range(0, len(missing), 100):
        # A search by key fails as a whole when one of the keys does not exist.
        try:
            resp = _jira_request(
                f"{base_url}/rest/api/3/issue/bulkfetch", email, api_token,
                {"issueIdsOrKeys": missing[start : start + 100], "fields": fields}, pacer,
            )
        except Exception as exc:
            print(f"       [jira] Older tickets could not be read, continuing without them: {exc}")
            break
        for issue in resp.get("issues") or []:
            store(issue)

    return stats


def sync_jira(
    db: WorkspaceDB,
    config: dict[str, Any],
    *,
    since_dt: datetime | None = None,
) -> dict[str, Any]:
    """
    Syncs Jira Cloud issues using POST /rest/api/3/search/jql (nextPageToken pagination).
    Supports one or multiple Jira Cloud sites via `jira.targets` (each bound to a project)
    as well as legacy single-site `jira.base_url`.
    `complete` in the result is True only when every configured site was read without errors.
    """
    if load_dotenv is not None:
        load_dotenv()

    jira_cfg = config.get("jira", {})
    if not jira_cfg.get("enabled", False):
        return {"inserted": 0, "updated": 0, "unchanged": 0}

    lookback_days = int(jira_cfg.get("lookback_days", 30))
    if since_dt is not None:
        days_delta = max(1, (datetime.now(timezone.utc) - since_dt).days + 1)
        lookback_days = max(lookback_days, days_delta)

    user_email = str((config.get("user") or {}).get("email") or "").strip()
    default_email = str(jira_cfg.get("email") or user_email).strip()
    default_token_env = str(jira_cfg.get("token_env", "JIRA_API_TOKEN")).strip()

    raw_targets = list(jira_cfg.get("targets") or [])
    if not raw_targets:
        base_url = str(jira_cfg.get("base_url", "")).strip().rstrip("/")
        if not base_url:
            return {"inserted": 0, "updated": 0, "unchanged": 0}
        proj_keys = [
            str(k).strip().upper()
            for k in (jira_cfg.get("project_keys") or [])
            if str(k).strip()
        ]
        if not proj_keys:
            proj_keys = [
                str(p.get("shorthand", "")).strip().upper()
                for p in (config.get("projects") or [])
                if str(p.get("shorthand", "")).strip()
            ]
        if not proj_keys:
            host = jira_identity.origin(base_url).removeprefix("https://")
            print(f"       [jira] Skipping {host}: set Jira project keys or a project shorthand.")
            return {"inserted": 0, "updated": 0, "unchanged": 0}
        raw_targets = [{
            "base_url": base_url,
            "email": default_email,
            "project_keys": proj_keys,
            "project": "",
            "token_env": default_token_env,
        }]

    identities = jira_identity.Issues(db, config)
    identities.remember_competition(db)
    scoped = jira_identity.scoped_format(db, config)
    if scoped:
        identities.quarantine(db)
    else:
        identities.check_legacy_write()
    total: dict[str, Any] = {"inserted": 0, "updated": 0, "unchanged": 0, "complete": True}
    ran_any = False
    for target in raw_targets:
        base_url = str(target.get("base_url") or "").strip().rstrip("/")
        proj_keys = [str(k).strip().upper() for k in (target.get("project_keys") or []) if str(k).strip()]
        if not base_url:
            continue
        host = jira_identity.origin(base_url).removeprefix("https://")
        if not proj_keys:
            print(f"       [jira] Skipping {host}: set Jira project keys or a project shorthand.")
            continue
        api_token = str(target.get("token") or "").strip()
        if not api_token:
            token_env = str(target.get("token_env") or default_token_env).strip()
            api_token = os.environ.get(token_env, "").strip()
        if not api_token:
            print(f"       [jira] Info: no API token set for {host}, skipping.")
            total["complete"] = False
            continue
        email = str(target.get("email") or default_email).strip()
        if not email:
            print(f"       [jira] Info: jira.email / user.email is empty for {host}, skipping.")
            total["complete"] = False
            continue
        ran_any = True
        part = _sync_jira_target(
            db,
            base_url=base_url,
            email=email,
            api_token=api_token,
            proj_keys=proj_keys,
            lookback_days=lookback_days,
            project_override=str(target.get("project") or ""),
            identities=identities,
            scoped=scoped,
        )
        for k in ("inserted", "updated", "unchanged"):
            total[k] += part[k]
        total["complete"] = total["complete"] and bool(part.get("complete", False))

    if not ran_any:
        return {"inserted": 0, "updated": 0, "unchanged": 0}
    return total
