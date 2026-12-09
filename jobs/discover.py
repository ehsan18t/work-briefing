"""Options only the runner can list, because the tokens live in its secrets.

Each run saves the GitHub repositories and Jira projects and statuses its tokens can see.
The website offers them as pickers.
"""
from __future__ import annotations

import base64
import json
import os
import urllib.request
from dataclasses import dataclass
from typing import Any

from connectors.rate_limit import SAME_HOST

MAX_PAGES = 5


@dataclass(frozen=True)
class Listing:
    items: list[tuple[str, str]]
    complete: bool = True


def _get(url: str, headers: dict[str, str]) -> Any:
    req = urllib.request.Request(url, headers={**headers, "User-Agent": "work-briefing-job"})
    with SAME_HOST.open(req, timeout=30) as resp:
        return json.loads(resp.read())


def github_repos() -> Listing:
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if not token:
        return Listing([], False)
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"}
    out: list[tuple[str, str]] = []
    complete = False
    for page in range(1, MAX_PAGES + 1):
        rows = _get(f"https://api.github.com/user/repos?per_page=100&sort=pushed&page={page}", headers)
        out += [(r["full_name"], r.get("description") or "") for r in rows]
        if len(rows) < 100:
            complete = True
            break
    return Listing(out, complete)


def _jira_site_options(base: str, email: str, token: str) -> tuple[Listing, list[str]]:
    auth = base64.b64encode(f"{email}:{token}".encode()).decode()
    headers = {"Authorization": f"Basic {auth}", "Accept": "application/json"}
    projects: list[tuple[str, str]] = []
    complete = False
    start = 0
    for _ in range(MAX_PAGES):
        data = _get(f"{base}/rest/api/3/project/search?maxResults=100&startAt={start}", headers)
        projects += [(p["key"], p.get("name", "")) for p in data.get("values", [])]
        if data.get("isLast", True):
            complete = True
            break
        start += 100
    statuses = sorted({s["name"] for s in _get(f"{base}/rest/api/3/status", headers) if s.get("name")})
    return Listing(projects, complete), statuses


def jira_options(config: dict[str, Any]) -> dict[str, Listing]:
    from urllib.parse import urlsplit

    from jobs.settings import jira_tokens_by_origin, origin

    jira = config.get("jira") or {}
    default_email = str(jira.get("email") or (config.get("user") or {}).get("email") or "")
    targets = list(jira.get("targets") or [])
    if not targets and jira.get("base_url"):
        targets = [{"base_url": jira.get("base_url"), "email": default_email}]
    tokens = jira_tokens_by_origin()
    single_token = os.environ.get("JIRA_API_TOKEN", "").strip()

    all_projects: list[tuple[str, str]] = []
    all_statuses: set[str] = set()
    all_complete = True
    out: dict[str, Listing] = {}
    multi = len(targets) > 1

    for target in targets:
        base = str(target.get("base_url") or "").strip().rstrip("/")
        if not base:
            continue
        site_origin = origin(base)
        tok = str(target.get("token") or "").strip()
        secret_email = ""
        if not tok and site_origin in tokens:
            tok, secret_email = tokens[site_origin]
        elif not tok and not tokens:
            tok = single_token
        email = str(target.get("email") or secret_email or default_email).strip()
        if not (tok and email):
            continue
        try:
            proj_listing, statuses = _jira_site_options(base, email, tok)
        except Exception:
            all_complete = False
            continue
        host = urlsplit(base).netloc.lower()
        out[f"jira_project:{host}"] = proj_listing
        out[f"jira_status:{host}"] = Listing([(s, "") for s in statuses], True)
        for key, label in proj_listing.items:
            all_projects.append((key, f"{label} ({host})" if multi and label else (label or (host if multi else ""))))
        all_statuses.update(statuses)
        all_complete = all_complete and proj_listing.complete

    if not out:
        return {}
    out["jira_project"] = Listing(all_projects, all_complete)
    out["jira_status"] = Listing([(s, "") for s in sorted(all_statuses)], all_complete)
    return out


KINDS = {"github": ("github_repo",), "jira": ("jira_project", "jira_status")}


def discover(config: dict[str, Any]) -> dict[str, Listing]:
    """Listings per kind, only for enabled sources. Never raises: a listing failure
    must not fail the run, and a kind that failed is left out rather than reported empty."""
    found: dict[str, Listing] = {}
    if (config.get("github") or {}).get("enabled"):
        try:
            found["github_repo"] = github_repos()
        except Exception:
            pass
    if (config.get("jira") or {}).get("enabled"):
        try:
            found |= jira_options(config)
        except Exception:
            pass
    return found
