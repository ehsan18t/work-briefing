from __future__ import annotations

import hashlib
import json
import os
import random
import re
import time
import urllib.error
import urllib.request
from collections.abc import Iterable
from datetime import datetime, timedelta, timezone
from http.client import IncompleteRead
from typing import Any

from connectors.rate_limit import QuotaPacer, temporary_read_failure
from core import about, localtime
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
            with exc:
                if exc.code not in (429, 500, 502, 503, 504) or attempt == max_retries:
                    body = exc.read().decode("utf-8", errors="replace")
                    if attempt == max_retries or exc.code != 403 or "rate limit" not in body.lower():
                        raise RuntimeError(f"GitHub HTTP {exc.code} on {url}: {body[:250]}") from exc
            reason = f"HTTP {exc.code}"
        except (OSError, IncompleteRead) as exc:
            if attempt == max_retries or not temporary_read_failure(exc):
                raise
            reason = "Temporary read failure"
        wait = min(60.0, (2**attempt) * 5.0) + random.uniform(0.5, 2.0)
        print(f"       [github] {reason}, retrying in {wait:.1f}s...")
        time.sleep(wait)


def _my_request_time(repo: str, num: int, username: str, token: str, pacer: QuotaPacer) -> str:
    """When I was last asked to review: the newest `review_requested` timeline event naming me."""
    latest = ""
    for page in range(1, 6):
        events = _github_get(
            f"https://api.github.com/repos/{repo}/issues/{num}/timeline?per_page=100&page={page}", token, pacer
        )
        for e in events:
            who = ((e.get("requested_reviewer") or {}).get("login") or "").lower()
            if e.get("event") == "review_requested" and who == username:
                latest = max(latest, str(e.get("created_at") or ""))
        if len(events) < 100:
            break
    return latest


OTHER_HEALTH_KEYS = ("changes_requested", "conflicts")


def _ci_failing(response: Any) -> bool | None:
    """A partial response can prove a failure, but cannot rule one out."""
    runs = response.get("check_runs") if isinstance(response, dict) else None
    if not isinstance(runs, list):
        return None
    if any(isinstance(r, dict) and r.get("conclusion") in ("failure", "timed_out") for r in runs):
        return True
    if response.get("total_count", len(runs)) != len(runs):
        return None
    if any(not isinstance(r, dict) or not isinstance(r.get("conclusion"), str) or not r["conclusion"].strip() for r in runs):
        return None
    return False


def _pr_token(payload: dict[str, Any]) -> str:
    fingerprint = json.dumps(
        {k: v for k, v in payload.items() if k != "updated_at"}, sort_keys=True
    )
    return hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]


def _my_pr_health(repo: str, num: int, token: str, pacer: QuotaPacer) -> dict[str, bool | None]:
    base = f"https://api.github.com/repos/{repo}"
    detail = _github_get(f"{base}/pulls/{num}", token, pacer)
    # GitHub computes conflicts on demand and answers "unknown" until it has.
    for _ in range(3):
        if detail.get("mergeable_state") != "unknown":
            break
        time.sleep(2)
        detail = _github_get(f"{base}/pulls/{num}", token, pacer)
    latest: dict[str, str] = {}
    page = 1
    while True:
        reviews = _github_get(f"{base}/pulls/{num}/reviews?per_page=100&page={page}", token, pacer)
        for r in reviews:
            if r.get("state") in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED"):
                latest[(r.get("user") or {}).get("login", "")] = r["state"]
        if len(reviews) < 100:
            break
        page += 1
    try:
        checks = _github_get(
            f"{base}/commits/{detail['head']['sha']}/check-runs?per_page=100", token, pacer
        )
    except RuntimeError as exc:
        # Fine-grained tokens often cannot read checks, which says nothing about CI.
        if "HTTP 403" not in str(exc) and "HTTP 404" not in str(exc):
            raise
        checks = None
    return {
        "changes_requested": "CHANGES_REQUESTED" in latest.values(),
        "ci_failing": _ci_failing(checks),
        "conflicts": detail.get("mergeable_state") == "dirty",
    }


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


def pr_aliases(keys: Iterable[str]) -> dict[str, str | None]:
    """Keep stored spelling, including the task kind. None means manual repair is needed."""
    aliases: dict[str, str | None] = {}
    for key in keys:
        folded = key.lower()
        if aliases.setdefault(folded, key) != key:
            aliases[folded] = None
    return aliases


def sync_github(
    db: WorkspaceDB,
    config: dict[str, Any],
    *,
    since_dt: datetime | None = None,
) -> dict[str, int]:
    """
    Syncs GitHub Pull Requests (open, merged, closed) for configured repos.
    Stores all recent PRs with their live state, and the health of your own open PRs.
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
    # A short backfill must not hide the state of older open PRs.
    earliest = now - timedelta(days=lookback_days)
    since_dt = min(since_dt, earliest) if since_dt else earliest
    since_iso = since_dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    projects_cfg = config.get("projects") or []
    pacer = QuotaPacer(200, min_interval_sec=0.05, label="github")
    stats: dict[str, Any] = {
        "inserted": 0, "updated": 0, "unchanged": 0, "repos_checked": 0, "complete": True,
    }

    aliases = pr_aliases(db.get_existing_source_keys("github"))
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

                candidate = f"github:{repo_full}#{num}"
                source_key = aliases.setdefault(candidate.lower(), candidate)
                if source_key is None:
                    print(f"       [github] Skipping ambiguous stored aliases for {candidate}; manual repair required.")
                    continue
                thread = source_key.removeprefix("github:")
                stored_repo = thread.rsplit("#", 1)[0]
                prev = db.get_raw_item_payload(source_key)
                # The action token includes the URL as well as the repository spelling.
                url = pr.get("html_url", "")
                previous_url = (prev or {}).get("url")
                if previous_url and previous_url.lower() == (url or "").lower():
                    url = previous_url
                prev_review = (prev or {}).get("my_review", "none")
                if prev_review == "requested" and live_state in ("OPEN", "DRAFT"):
                    prev_review = "none"

                # GitHub drops a reviewer from requested_reviewers once they review,
                # so a current request outranks any earlier review.
                my_review_state = "requested" if my_review_requested else prev_review
                prior_review = str((prev or {}).get("prior_review") or "none")
                if (
                    check_reviews
                    and username
                    and live_state in ("OPEN", "DRAFT")
                    and not is_author
                ):
                    try:
                        reviewed = _my_review_state(
                            repo_full, num, username, token, pacer
                        )
                        if my_review_requested:
                            prior_review = reviewed
                        else:
                            my_review_state = reviewed
                            if reviewed != "none":
                                prior_review = reviewed
                    except Exception as exc:
                        pr_date = updated_at[:10] if updated_at else ""
                        tag = f"[{pr_date}] {repo_full}#{num}" if pr_date else f"{repo_full}#{num}"
                        print(f"       [github] ERROR reading reviews of {tag}: {exc}")
                        stats["complete"] = False

                # Only a new request may reopen a review I closed, never a rename or a new reviewer.
                request_at = (prev or {}).get("my_request_at", "")
                if my_review_requested:
                    try:
                        request_at = _my_request_time(repo_full, num, username, token, pacer) or request_at
                    except Exception as exc:
                        pr_date = updated_at[:10] if updated_at else ""
                        tag = f"[{pr_date}] {repo_full}#{num}" if pr_date else f"{repo_full}#{num}"
                        print(f"       [github] ERROR reading the timeline of {tag}: {exc}")

                payload: dict[str, Any] = {
                    "repo": stored_repo,
                    "number": num,
                    "project": project,
                    "title": pr.get("title", ""),
                    "author": author,
                    "mine": is_author,
                    "live_state": live_state,
                    "my_review": my_review_state,
                    "requested_reviewers": req_reviewers,
                    "my_request_at": request_at,
                    "url": url,
                    "updated_at": localtime.local_stamp(updated_at) if updated_at else "",
                }
                if my_review_requested and prior_review in ("CHANGES_REQUESTED", "COMMENTED", "APPROVED"):
                    payload["prior_review"] = prior_review
                    payload["re_review"] = True
                if merged_at:
                    payload["merged_at"] = localtime.local_day(merged_at)
                elif closed_at:
                    payload["closed_at"] = localtime.local_day(closed_at)

                if is_author and live_state in ("OPEN", "DRAFT"):
                    try:
                        payload |= _my_pr_health(repo_full, num, token, pacer)
                    except Exception as exc:
                        print(f"       [github] ERROR reading state of {repo_full}#{num}: {exc}")
                        stats["complete"] = False
                        payload |= {k: (prev or {}).get(k) for k in OTHER_HEALTH_KEYS}
                        payload["ci_failing"] = None
                    if payload["ci_failing"] is None:
                        # Keep the last known result for this PR, not a claim about its current head.
                        # Availability changes the raw record but must not reopen a manual dismissal.
                        payload["ci_failing"] = (prev or {}).get("ci_failing")
                        payload["ci_action_token"] = _pr_token(payload)
                        payload["ci_unavailable"] = True

                mod_hash = _pr_token(payload)

                res = db.upsert_raw_item(
                    source_key=source_key,
                    source_type="github",
                    thread_id=thread,
                    container=stored_repo,
                    item_timestamp=updated_at or now.replace(microsecond=0).isoformat(),
                    modified_token=mod_hash,
                    payload=payload,
                    mark_unprocessed=False,
                )
                stats[res] += 1
                about.save(db, thread.lower(), pr.get("body") or "")

            if stop_paging or len(prs) < 100:
                break
            page += 1

    return stats
