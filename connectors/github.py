from __future__ import annotations

import hashlib
import json
import os
import random
import re
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any

from connectors.rate_limit import QuotaPacer
from core import localtime
from core.db import WorkspaceDB

try:
    from dotenv import load_dotenv
except ImportError:
    load_dotenv = None


def _github_get(
    url: str, token: str, pacer: QuotaPacer, max_retries: int = 4
) -> Any:
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "work-briefing-cli",
    }
    for attempt in range(max_retries + 1):
        pacer.acquire(1)
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")
            if exc.code in (429, 500, 502, 503, 504) or (
                exc.code == 403 and "rate limit" in body.lower()
            ):
                if attempt < max_retries:
                    wait = min(60.0, (2**attempt) * 5.0) + random.uniform(0.5, 2.0)
                    print(f"       [github] HTTP {exc.code}, retrying in {wait:.1f}s...")
                    time.sleep(wait)
                    continue
            raise RuntimeError(f"GitHub HTTP {exc.code} on {url}: {body[:250]}") from exc


def _active_task_pr_numbers(db: WorkspaceDB) -> set[str]:
    nums: set[str] = set()
    for t in db.get_active_tasks():
        blob = f"{t['title']} {t['notes']}"
        nums.update(re.findall(r"#(\d+)\b", blob))
    return nums


def _my_review_state(
    repo_full: str, num: int, username: str, token: str, pacer: QuotaPacer
) -> str:
    states: list[str] = []
    page = 1
    while True:
        reviews = _github_get(
            f"https://api.github.com/repos/{repo_full}/pulls/{num}/reviews"
            f"?per_page=100&page={page}",
            token,
            pacer,
        )
        states += [
            (r.get("state") or "").upper()
            for r in reviews
            if ((r.get("user") or {}).get("login") or "").lower() == username
        ]
        if len(reviews) < 100:
            break
        page += 1
    # A comment after an approval leaves the approval standing.
    decisive = [s for s in states if s in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED")]
    if decisive and decisive[-1] != "DISMISSED":
        return decisive[-1]
    return "COMMENTED" if "COMMENTED" in states else "none"


def _infer_project_for_repo(
    repo_full: str, explicit_project: str | None, projects_cfg: list[dict[str, Any]]
) -> str:
    if explicit_project:
        return explicit_project
    rlow = repo_full.lower()
    for p in projects_cfg:
        name = str(p.get("name", "")).strip()
        short = str(p.get("shorthand") or name).strip()
        if (name and name.lower() in rlow) or (short and short.lower() in rlow):
            return short
    return "General"


def sync_github(
    db: WorkspaceDB,
    config: dict[str, Any],
    *,
    since_dt: datetime | None = None,
) -> dict[str, int]:
    """
    Syncs GitHub Pull Requests (open, merged, closed) for configured repos.
    Stores ALL recent PRs locally as ground truth; queues only PRs relevant to you
    (author, requested reviewer, reviewed by you, or referenced in active tasks).
    `complete` in the result is True only when every repo was read without errors.
    """
    if load_dotenv is not None:
        load_dotenv()

    gh_cfg = config.get("github", {})
    if not gh_cfg.get("enabled", False):
        return {"inserted": 0, "updated": 0, "unchanged": 0, "repos_checked": 0}

    repos_raw = gh_cfg.get("repos") or []
    if not repos_raw:
        return {"inserted": 0, "updated": 0, "unchanged": 0, "repos_checked": 0}

    token_env = str(gh_cfg.get("token_env", "GITHUB_TOKEN")).strip()
    token = os.environ.get(token_env, "").strip()
    if not token:
        print(
            f"       [github] Info: {token_env} not set in .env, skipping GitHub sync."
        )
        return {"inserted": 0, "updated": 0, "unchanged": 0, "repos_checked": 0}

    username = str(gh_cfg.get("username", "")).strip().lower()
    check_reviews = bool(gh_cfg.get("check_open_pr_reviews", True))
    lookback_days = int(gh_cfg.get("lookback_days", 30))
    now = datetime.now(timezone.utc)
    if since_dt is None:
        since_dt = now - timedelta(days=lookback_days)
    since_iso = since_dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    projects_cfg = config.get("projects") or []
    active_pr_nums = _active_task_pr_numbers(db)
    pacer = QuotaPacer(200, min_interval_sec=0.05, label="github")
    stats: dict[str, Any] = {
        "inserted": 0, "updated": 0, "unchanged": 0, "repos_checked": 0, "complete": True,
    }
    existing_keys = db.get_existing_source_keys("github")

    for entry in repos_raw:
        if isinstance(entry, dict):
            repo_full = str(entry.get("repo", "")).strip()
            explicit_proj = str(entry.get("project", "")).strip() or None
        else:
            repo_full = str(entry).strip()
            explicit_proj = None
        if "/" not in repo_full:
            print(f"       [github] ERROR: '{repo_full}' is not 'owner/repo'.")
            stats["complete"] = False
            continue
        first_sync = not any(k.startswith(f"github:{repo_full}#") for k in existing_keys)

        project = _infer_project_for_repo(repo_full, explicit_proj, projects_cfg)
        stats["repos_checked"] += 1
        page = 1

        while True:
            url = (
                f"https://api.github.com/repos/{repo_full}/pulls"
                f"?state=all&sort=updated&direction=desc&per_page=100&page={page}"
            )
            try:
                prs = _github_get(url, token, pacer)
            except Exception as exc:
                print(f"       [github] ERROR fetching {repo_full}: {exc}")
                stats["complete"] = False
                break

            if not prs:
                break

            stop_paging = False
            for pr in prs:
                updated_at = pr.get("updated_at") or ""
                if updated_at and updated_at < since_iso:
                    stop_paging = True
                    break

                num = int(pr["number"])
                author = (pr.get("user") or {}).get("login", "")
                raw_state = (pr.get("state") or "open").lower()
                merged_at = pr.get("merged_at")
                closed_at = pr.get("closed_at")
                is_draft = bool(pr.get("draft"))

                if merged_at:
                    live_state = "MERGED"
                elif raw_state == "closed":
                    live_state = "CLOSED"
                elif is_draft:
                    live_state = "DRAFT"
                else:
                    live_state = "OPEN"

                req_reviewers = [
                    (r.get("login") or "") for r in (pr.get("requested_reviewers") or [])
                ]
                my_review_requested = bool(
                    username and any(r.lower() == username for r in req_reviewers)
                )
                is_author = bool(username and author.lower() == username)

                source_key = f"github:{repo_full}#{num}"
                prev = db.get_raw_item_payload(source_key)
                prev_review = (prev or {}).get("my_review", "none")

                # GitHub drops a reviewer from requested_reviewers once they review,
                # so a current request outranks any earlier review.
                my_review_state = "requested" if my_review_requested else prev_review
                if (
                    check_reviews
                    and username
                    and live_state == "OPEN"
                    and not is_author
                    and not my_review_requested
                ):
                    try:
                        my_review_state = _my_review_state(
                            repo_full, num, username, token, pacer
                        )
                    except Exception as exc:
                        print(f"       [github] ERROR reading reviews of {repo_full}#{num}: {exc}")
                        stats["complete"] = False

                is_mine = is_author or my_review_state != "none"
                # History from the first sync is ground truth, not news.
                backlog = first_sync and live_state in ("MERGED", "CLOSED")
                is_relevant = (is_mine and not backlog) or str(num) in active_pr_nums

                payload: dict[str, Any] = {
                    "repo": repo_full,
                    "number": num,
                    "project": project,
                    "title": pr.get("title", ""),
                    "author": author,
                    "live_state": live_state,
                    "my_review": my_review_state,
                    "requested_reviewers": req_reviewers,
                    "url": pr.get("html_url", ""),
                    "updated_at": localtime.local_stamp(updated_at) if updated_at else "",
                }
                if merged_at:
                    payload["merged_at"] = localtime.local_day(merged_at)
                elif closed_at:
                    payload["closed_at"] = localtime.local_day(closed_at)

                fingerprint = json.dumps(
                    {
                        "title": payload["title"],
                        "live_state": live_state,
                        "my_review": my_review_state,
                        "requested_reviewers": sorted(req_reviewers),
                    },
                    sort_keys=True,
                )
                mod_hash = hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]

                res = db.upsert_raw_item(
                    source_key=source_key,
                    source_type="github",
                    thread_id=f"{repo_full}#{num}",
                    container=repo_full,
                    item_timestamp=updated_at or now.replace(microsecond=0).isoformat(),
                    modified_token=mod_hash,
                    payload=payload,
                    mark_unprocessed=is_relevant,
                )
                stats[res] += 1

            if stop_paging or len(prs) < 100:
                break
            page += 1

    return stats
