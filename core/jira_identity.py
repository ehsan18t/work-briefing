"""Jira Cloud keys are local to a site. Browse URLs are readable, qualified refs."""
from __future__ import annotations

import json
import re
from collections import defaultdict
from datetime import datetime
from typing import Any, Iterable
from urllib.parse import urlsplit

from core.db import WorkspaceDB

FORMAT_VERSION = 5
CUTOVER_REQUIRED = ("Jira issue keys have competing or uncertain site ownership. Jira was not synced. "
                    "Complete the site-identity cutover before syncing overlapping keys; see docs/JIRA_IDENTITY.md.")

# A preceding reader treats every 'jira' row as a globally keyed issue. Use a
# distinct discriminator so that it cannot consume new evidence by the bare key.
SCOPED = "jira_issue"
HISTORY = "jira_history"
AMBIGUOUS = "jira_ambiguous"
TYPES = ("jira", SCOPED, HISTORY, AMBIGUOUS)
SHARED_PREFIXES = "jira_shared_key_prefixes"

_KEY = r"[A-Z][A-Z0-9]{1,9}-\d+"
# Consume a browse URL as one reference: its tail is never also a bare key.
_URL = re.compile(r"https?://[^\s<>()]+", re.IGNORECASE)
_BARE = re.compile(rf"\b{_KEY}\b")
_MENTION = re.compile(rf"(?P<url>(?i:{_URL.pattern}))|\b(?P<key>{_KEY})\b")
_LABEL = re.compile(rf"\[({_KEY})\]\($")


def event_time(value: str | None) -> datetime | None:
    """Only a provider instant with an explicit offset is usable as event evidence."""
    if value:
        try:
            dt = datetime.fromisoformat(value)
            if dt.tzinfo is not None:
                return dt
        except ValueError:
            pass
    return None


def origin(url: str) -> str:
    try:
        parsed = urlsplit(str(url or "").strip())
        if parsed.scheme != "https" or not parsed.hostname or parsed.username is not None or parsed.password is not None:
            return ""
        host, port = parsed.hostname.lower(), parsed.port
        if ":" in host:
            host = f"[{host}]"
        return f"https://{host}" + (f":{port}" if port is not None and port != 443 else "")
    except ValueError:
        return ""


def issue_ref(site: str, key: str) -> str:
    return f"{site}/browse/{key.upper()}"


def browse_ref(url: str) -> str:
    """Canonicalize an actual browse link, not just an arbitrary URL mentioning a key."""
    site = origin(url)
    if site and (m := re.fullmatch(r"/browse/([A-Z][A-Z0-9_]*-\d+)/?", urlsplit(url).path, re.IGNORECASE)):
        return issue_ref(site, m[1])
    return ""


def qualified_first(refs: Iterable[str]) -> list[str]:
    """A link qualifies its repeated bare label, including in Markdown and old saved refs."""
    refs = list(dict.fromkeys(refs))
    linked = {r.rsplit("/", 1)[-1] for r in refs if r.startswith("https://") and "/browse/" in r}
    return [r for r in refs if r not in linked]


def _scan(text: str) -> tuple[list[str], set[str]]:
    found, unsupported = [], set()
    for m in _MENTION.finditer(text):
        if not m["url"]:
            found.append(m["key"])
        elif ref := browse_ref(m["url"].rstrip(".,;:!?]")):
            found.append(ref)
        else:
            # A key in an unrelated URL or board-view query is not a bare
            # reference. Do not guess a different site's ticket from its label.
            unsupported.update(_BARE.findall(m["url"]))
            if label := _LABEL.search(text[:m.start()]):
                unsupported.add(label[1])
    return qualified_first(r for r in found if r not in unsupported), unsupported


def mentioned(text: str) -> list[str]:
    return _scan(text)[0]


def unsupported_keys(texts: Iterable[str]) -> set[str]:
    return {key for text in texts for key in _scan(text)[1]}


def bind(refs: Iterable[str], context: Iterable[str]) -> set[str]:
    """Qualify existing named keys using explicit links; never infer new objectives from context."""
    refs = set(refs)
    keys = {r for r in refs if "#" not in r and "://" not in r}
    links = (r for text in context for r in mentioned(text) if "://" in r and r.rsplit("/", 1)[-1] in keys)
    return set(qualified_first([*refs, *links]))


def with_context(direct: Iterable[str], nearby: Iterable[str]) -> set[str]:
    """A task's own explicit site takes precedence over siblings in its shared source."""
    direct = qualified_first(direct)
    scoped = {r.rsplit("/", 1)[-1] for r in direct if r.startswith("https://")}
    return set(qualified_first([*direct, *(r for r in nearby if r.rsplit("/", 1)[-1] not in scoped)]))


def configured_sites(config: dict[str, Any]) -> dict[str, set[str]]:
    sites: dict[str, set[str]] = defaultdict(set)

    def add(url: str, keys: Iterable[str]) -> None:
        if site := origin(url):
            for key in keys:
                sites[str(key).strip().upper()].add(site)

    cfg = config.get("jira") or {}
    for target in cfg.get("targets") or []:
        add(target.get("base_url"), target.get("project_keys") or [])
    # Hosted sync filters targets by available pins. An unavailable site remains
    # a possible owner of a bare key; the workspace's selected projects remain intact.
    projects = config.get("projects") or []
    for p in projects:
        add(p.get("jira_site"), p.get("jira_project_keys") or [p.get("shorthand") or ""])
    add(cfg.get("base_url"), cfg.get("project_keys") or [p.get("shorthand") or "" for p in projects if not p.get("jira_site")])
    return sites


def scoped_format(db: WorkspaceDB, config: dict[str, Any]) -> bool:
    """Hosted mode comes only from the workspace floor observed by this snapshot."""
    with db.connect() as conn:
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_snapshot_fence'").fetchone():
            if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_jira_format'").fetchone():
                return False  # Private copy predating the format gate.
            row = conn.execute("SELECT min_job_version FROM _jira_format").fetchone()
            return bool(row and row[0] >= FORMAT_VERSION)
    return (config.get("jira") or {}).get("site_scoped_identity") is True


class Issues:
    """Effective raw rows and optional unambiguous aliases. Never changes stored history."""

    def __init__(self, db: WorkspaceDB, config: dict[str, Any]):
        self.rows: dict[str, dict[str, Any]] = {}   # scoped browse URL, or readable legacy key
        self.aliases: dict[str, str] = {}          # valid bare key / legacy link -> effective row ref
        self.legacy: dict[str, dict[str, Any]] = {}
        self.sites = configured_sites(config)
        self.previously_shared = set(json.loads(db.get_sync_value(SHARED_PREFIXES) or "[]"))
        self.shared = self.previously_shared | {p for p, sites in self.sites.items() if len(sites) > 1}
        self.ambiguous: set[str] = set()
        self.has_scoped_history = False
        observed: dict[str, set[str]] = defaultdict(set)
        with db.connect() as conn:
            for t in conn.execute("SELECT source_id,link FROM tasks WHERE source_id LIKE 'jira:%'"):
                key = t["source_id"].removeprefix("jira:")
                if ref := browse_ref(key):
                    self.has_scoped_history = True
                    observed[ref.rsplit("/", 1)[-1]].add(origin(ref))
                else:
                    if (link := browse_ref(t["link"])) and link.endswith("/" + key):
                        observed[key].add(origin(link))
                    else:
                        self.ambiguous.add(key)
        for row in db.get_raw_items(*TYPES):
            p = row["payload"]
            key = p["key"]
            ref = browse_ref(p.get("url") or "")
            site = origin(p.get("url") or "")
            if site:
                observed[key].add(site)
            self.has_scoped_history |= row["source_type"] != "jira"
            if row["source_type"] == AMBIGUOUS:
                self.ambiguous.add(key)
            if row["source_key"] == f"jira:{key}":
                self.legacy[key] = row
                if ref != issue_ref(site, key):
                    self.ambiguous.add(key)
            elif row["source_type"] == SCOPED and ref and row["source_key"] == f"jira:{ref}" and ref == issue_ref(site, key):
                self.rows[ref] = row

        for key in observed.keys() | self.legacy.keys():
            sites = observed[key] | self.sites.get(key.partition("-")[0], set())
            if len(sites) != 1 or key.partition("-")[0] in self.shared:
                self.ambiguous.add(key)
            if key in self.ambiguous:
                continue
            ref = issue_ref(next(iter(sites)), key)
            if ref in self.rows:
                self.aliases[key] = ref
            elif (old := self.legacy.get(key)) and old["source_type"] == "jira":
                # The pre-namespace writer saved a browse URL with every issue.
                if browse_ref(old["payload"].get("url") or "") == ref:
                    self.rows[key] = old
                    self.aliases[ref] = key

    def resolve(self, ref: str) -> str:
        ref = browse_ref(ref) if "://" in ref else ref.upper()
        return ref if ref in self.rows else self.aliases.get(ref, "")

    def row(self, ref: str) -> dict[str, Any] | None:
        return self.rows.get(self.resolve(ref))

    def ambiguous_key(self, key: str) -> bool:
        return key in self.ambiguous or key.partition("-")[0] in self.shared

    def remember_competition(self, db: WorkspaceDB) -> None:
        # Even a pre-cutover refusal must not let removing a site subsequently
        # turn a previously shared namespace into unique proof. No raw/task edit.
        if self.shared != self.previously_shared:
            db.set_sync_value(SHARED_PREFIXES, json.dumps(sorted(self.shared)))

    def unbound_meeting_refs(self, db: WorkspaceDB, sources: Iterable[str], refs: Iterable[str]) -> set[str]:
        # A meeting document holds many asks. A conflicting link in it can
        # disprove a bare binding, but cannot assign a sibling's link to this task.
        bare = {r for r in refs if "://" not in r and "#" not in r}
        denied: set[str] = set()
        if bare:
            for src in sources:
                if not src.startswith("transcript:"):
                    continue
                doc = db.get_transcript_by_id(src.removeprefix("transcript:")) or {}
                text = "\n".join(str(doc.get(f) or "") for f in ("raw_markdown", "extracted_yaml"))
                if not text.strip():
                    return bare
                links, unsupported = _scan(text)
                denied.update(bare & unsupported)
                for link in links:
                    key = link.rsplit("/", 1)[-1]
                    if link != key and key in bare and self.resolve(key) != self.resolve(link):
                        denied.add(key)
        return denied

    def check_legacy_write(self) -> None:
        # No passive activation on an ordinary merge. Nor should a restored
        # pre-cutover config silently resume writing bare keys over scoped data.
        if (self.has_scoped_history or self.shared.intersection(self.sites)
                or any(k.partition("-")[0] in self.sites for k in self.ambiguous)):
            raise ValueError(CUTOVER_REQUIRED)

    def quarantine(self, db: WorkspaceDB) -> None:
        # A competing configured site need not have returned an issue yet.
        # Keep the original key/payload and withdraw it from legacy readers.
        with db.connect() as conn:
            conn.executemany("UPDATE raw_items SET source_type=? WHERE source_key=? AND source_type IN ('jira', ?)",
                             [(AMBIGUOUS, row["source_key"], HISTORY) for key, row in self.legacy.items()
                              if key in self.ambiguous and row["source_type"] != AMBIGUOUS])
