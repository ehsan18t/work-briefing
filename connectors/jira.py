from __future__ import annotations

import base64
import hashlib
import json
import os
import random
import re
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any

from connectors.rate_limit import QuotaPacer
from core import localtime
from core.db import WorkspaceDB

try:
    from dotenv import load_dotenv
except ImportError:
    load_dotenv = None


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
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace")
            if exc.code in (429, 500, 502, 503, 504) and attempt < max_retries:
                wait = min(60.0, (2**attempt) * 5.0) + random.uniform(0.5, 2.0)
                print(f"       [jira] HTTP {exc.code}, retrying in {wait:.1f}s...")
                time.sleep(wait)
                continue
            raise RuntimeError(f"Jira HTTP {exc.code}: {err_body[:300]}") from exc

    raise RuntimeError("Jira request exhausted retries.")


def _active_task_jira_keys(db: WorkspaceDB) -> set[str]:
    keys: set[str] = set()
    for t in db.get_active_tasks():
        blob = f"{t['title']} {t['notes']}"
        keys.update(k.upper() for k in re.findall(r"\b([A-Z]{2,10}-\d+)\b", blob))
    return keys


def _to_utc(value: str | None) -> str | None:
    if not value:
        return None
    dt = datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%f%z")
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sync_jira(
    db: WorkspaceDB,
    config: dict[str, Any],
    *,
    since_dt: datetime | None = None,
) -> dict[str, int]:
    """
    Syncs Jira Cloud issues using POST /rest/api/3/search/jql (nextPageToken pagination).
    Stores all recent/open issues locally as ground truth; queues only issues assigned to you,
    reported by you, or referenced in your active tasks.
    `complete` in the result is True only when every page was read without errors.
    """
    if load_dotenv is not None:
        load_dotenv()

    jira_cfg = config.get("jira", {})
    if not jira_cfg.get("enabled", False):
        return {"inserted": 0, "updated": 0, "unchanged": 0}

    base_url = str(jira_cfg.get("base_url", "")).strip().rstrip("/")
    if not base_url:
        return {"inserted": 0, "updated": 0, "unchanged": 0}

    token_env = str(jira_cfg.get("token_env", "JIRA_API_TOKEN")).strip()
    api_token = os.environ.get(token_env, "").strip()
    if not api_token:
        print(
            f"       [jira] Info: {token_env} not set in .env, skipping Jira sync."
        )
        return {"inserted": 0, "updated": 0, "unchanged": 0}

    user_cfg = config.get("user", {})
    email = str(jira_cfg.get("email") or user_cfg.get("email", "")).strip()
    if not email:
        print("       [jira] Info: jira.email / user.email is empty, skipping Jira sync.")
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
        return {"inserted": 0, "updated": 0, "unchanged": 0}

    lookback_days = int(jira_cfg.get("lookback_days", 30))
    if since_dt is not None:
        days_delta = max(1, (datetime.now(timezone.utc) - since_dt).days + 1)
        lookback_days = max(lookback_days, days_delta)

    proj_clause = ", ".join(f'"{k}"' for k in proj_keys)
    jql = (
        f"project IN ({proj_clause}) "
        f"AND (updated >= -{lookback_days}d OR statusCategory != Done) "
        f"ORDER BY updated DESC"
    )

    active_keys = _active_task_jira_keys(db)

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
        "duedate",
        "project",
    ]

    stats: dict[str, Any] = {"inserted": 0, "updated": 0, "unchanged": 0, "complete": True}
    try:
        # Match on accountId: a first-name alias is a substring of coworkers' names.
        my_id = _jira_request(
            f"{base_url}/rest/api/3/myself", email, api_token, None, pacer
        )["accountId"]
    except Exception as exc:
        print(f"       [jira] ERROR reading your Jira account: {exc}")
        stats["complete"] = False
        return stats
    first_sync = not db.get_existing_source_keys("jira")
    next_token: str | None = None
    now_iso = datetime.now(timezone.utc).replace(microsecond=0).isoformat()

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
            print(f"       [jira] ERROR querying Jira: {exc}")
            stats["complete"] = False
            break

        issues = resp.get("issues") or []
        for issue in issues:
            key = str(issue.get("key", "")).upper()
            f = issue.get("fields") or {}
            status_obj = f.get("status") or {}
            status_name = status_obj.get("name", "Unknown")
            status_cat = (status_obj.get("statusCategory") or {}).get("name", "Unknown")
            assignee = f.get("assignee")
            reporter = f.get("reporter")
            proj_key = (f.get("project") or {}).get("key", key.split("-")[0])
            updated = _to_utc(f.get("updated")) or now_iso

            is_mine = my_id in (
                (assignee or {}).get("accountId"),
                (reporter or {}).get("accountId"),
            )
            source_key = f"jira:{key}"
            # History from the first sync is ground truth, not news.
            backlog = first_sync and status_cat == "Done"
            is_relevant = (is_mine and not backlog) or key in active_keys

            payload: dict[str, Any] = {
                "key": key,
                "project": proj_key,
                "summary": f.get("summary", ""),
                "issue_type": (f.get("issuetype") or {}).get("name", "Task"),
                "status": status_name,
                "status_category": status_cat,
                "priority": (f.get("priority") or {}).get("name", "Medium"),
                "assignee": (assignee or {}).get("displayName") or "Unassigned",
                "reporter": (reporter or {}).get("displayName") or "",
                "due": f.get("duedate"),
                "url": f"{base_url}/browse/{key}",
                "updated": localtime.local_stamp(updated),
            }

            fingerprint = json.dumps(
                {
                    "summary": payload["summary"],
                    "status": status_name,
                    "status_category": status_cat,
                    "assignee": payload["assignee"],
                    "due": payload["due"],
                },
                sort_keys=True,
            )
            mod_hash = hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]

            res = db.upsert_raw_item(
                source_key=source_key,
                source_type="jira",
                thread_id=key,
                container=proj_key,
                item_timestamp=updated,
                modified_token=mod_hash,
                payload=payload,
                mark_unprocessed=is_relevant,
            )
            stats[res] += 1

        if resp.get("isLast") or not resp.get("nextPageToken"):
            break
        next_token = resp["nextPageToken"]

    return stats
