"""The hosted refresh job: `python -m jobs.refresh`, run by .github/workflows/refresh.yml.

Secrets come from the runner repository's environment, settings from the user's workspace
database. Actions logs in a public repository are public, so by default this prints only
allowlisted fields. BRIEFING_DEBUG=true prints the engine's own output for that run only.
"""
from __future__ import annotations

import contextlib
import io
import json
import logging
import os
import re
import sys
import tempfile
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterator

from jobs.hrana import DatabaseError, GuardFailed, Hrana, utc_now

JOB_VERSION = 6
REVIEW_PENDING = "hosted_review_pending"
MAX_BACKFILL_DAYS = 90
# Sources with a saved read position; one without gets the first-run window once.
INITIAL_CURSORS = (("gmail", "last_sync_gmail"), ("chat", "last_sync_chat"), ("drive_transcripts", "last_sync_drive"))
LEASE_MINUTES = 20
HEARTBEAT_SECONDS = 60
SOURCES = ("gmail", "calendar", "chat", "drive", "github", "jira")
GOOGLE = ("gmail", "calendar", "chat", "drive")
_SAFE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
FIELDS = ("run", "stage", "source", "state", "seconds", "items", "written", "pending", "category", "version")


class Stop(Exception):
    """Ends the run with a state and a message for the website."""

    def __init__(self, state: str, problem: str, category: str):
        super().__init__(problem)
        self.state, self.problem, self.category = state, problem, category


# Engine output worth keeping in the private run log: trouble, not progress.
_TROUBLE = re.compile(
    r"error|fail|warn|retry|retrying|rejected|left for|skipp|unavailable|quota|limit|denied|refused|"
    r"timeout|timed out|invalid|exception|traceback|http [45]\d\d|\b[45]\d\d\b",
    re.IGNORECASE,
)
_SECRET_ENV = ("GITHUB_TOKEN", "JIRA_API_TOKEN", "JIRA_SITES_JSON", "GEMINI_API_KEY", "TURSO_AUTH_TOKEN", "BRIEFING_JOB_KEY")
_EXTRA_SECRETS: set[str] = set()
_SECRET_PARAM = re.compile(r"\b(key|token|access_token|refresh_token|sig)=[^&\s'\"]+", re.IGNORECASE)
_BEARER = re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+")
LOG_HEAD, LOG_TAIL, LOG_LINE = 100, 200, 500
LOG_KEEP_RUNS = 20


def register_secret(value: str) -> None:
    v = value.strip()
    if len(v) >= 8:
        _EXTRA_SECRETS.add(v)


def redact(text: str) -> str:
    for name in _SECRET_ENV:
        value = os.environ.get(name, "").strip()
        if len(value) >= 8:
            text = text.replace(value, "***")
    for value in tuple(_EXTRA_SECRETS):
        text = text.replace(value, "***")
    return _BEARER.sub(r"\1 ***", _SECRET_PARAM.sub(r"\1=***", text))


class RunLog:
    """The private run log, saved on the run's row in the user's own database.

    Stage lines and anything that looks like trouble; progress lines are dropped. It keeps the
    first LOG_HEAD and last LOG_TAIL lines, so a long run stays one small row.
    """

    def __init__(self) -> None:
        self.head: list[str] = []
        self.tail: list[str] = []
        self.skipped = 0
        self.lock = threading.Lock()

    def add(self, text: str) -> None:
        text = redact(" ".join(str(text).split()))[:LOG_LINE]
        if not text:
            return
        line = f"{datetime.now(timezone.utc):%H:%M:%S} {text}"
        with self.lock:
            if len(self.head) < LOG_HEAD:
                self.head.append(line)
                return
            self.tail.append(line)
            if len(self.tail) > LOG_TAIL:
                self.tail.pop(0)
                self.skipped += 1

    def text(self) -> str:
        with self.lock:
            gap = [f"… {self.skipped} line(s) skipped …"] if self.skipped else []
            return "\n".join(self.head + gap + self.tail)


class _Sink(io.TextIOBase):
    """Stands in for stdout and stderr: keeps trouble lines for the run log, optionally echoing."""

    def __init__(self, log: RunLog, echo: Any = None):
        self.log, self.echo, self.buf = log, echo, ""

    def writable(self) -> bool:
        return True

    def write(self, s: str) -> int:
        if self.echo is not None:
            self.echo.write(s)
        self.buf += s
        *lines, self.buf = self.buf.split("\n")
        for line in lines:
            if _TROUBLE.search(line):
                self.log.add(line)
        return len(s)

    def flush(self) -> None:
        if self.echo is not None:
            self.echo.flush()


class Log:
    def __init__(self, debug: bool, out: Any = None):
        self.debug = debug
        self.out = out or sys.stdout
        self.private = RunLog()

    def note(self, text: str) -> None:
        """A line for the private run log only."""
        self.private.add(text)

    def event(self, detail: str = "", **fields: Any) -> None:
        # The private log keeps the full values; the public line only allowlisted ones.
        full = " ".join(f"{k}={fields[k]:.1f}" if isinstance(fields[k], float) else f"{k}={fields[k]}" for k in FIELDS if k in fields and k != "run")
        self.private.add(f"{full}{' · ' + detail if detail else ''}")
        parts = []
        for key in FIELDS:
            if key not in fields:
                continue
            value = fields[key]
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                value = str(value)
                if not _SAFE.match(value):
                    value = "?"
            elif isinstance(value, float):
                value = f"{value:.1f}"
            parts.append(f"{key}={value}")
        print("[job] " + " ".join(parts), file=self.out, flush=True)

    @contextlib.contextmanager
    def engine(self) -> Iterator[None]:
        """The engine prints titles and errors. Quiet mode keeps them off the public log: trouble
        lines go only to the private run log. Debug mode also echoes everything publicly."""
        prev = logging.root.manager.disable
        if not self.debug:
            logging.disable(logging.CRITICAL)
        sink = _Sink(self.private, echo=self.out if self.debug else None)
        try:
            with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                yield
        finally:
            logging.disable(prev)


def category(exc: BaseException) -> str:
    from core.models import ConfigError, DailyLimitReached
    from jobs.broker import BrokerError
    from jobs.settings import SettingsError

    if isinstance(exc, Stop):
        return exc.category
    for kind, name in (
        (GuardFailed, "claim_lost"), (DatabaseError, "database"), (BrokerError, "google_broker"),
        (SettingsError, "settings"), (ConfigError, "settings"), (DailyLimitReached, "model_quota"),
    ):
        if isinstance(exc, kind):
            return name
    return type(exc).__name__


def first_line(exc: BaseException) -> str:
    text = str(exc).strip().splitlines()
    return (text[0] if text else type(exc).__name__)[:300]


def origin(url: str) -> str:
    """scheme://host of an https address, lower-cased; empty for anything else."""
    from urllib.parse import urlsplit

    parts = urlsplit(url.strip())
    return f"https://{parts.netloc.lower()}" if parts.scheme == "https" and parts.netloc else ""


def env(name: str) -> str:
    return os.environ.get(name, "").strip()


def stale_before() -> str:
    return (datetime.now(timezone.utc) - timedelta(minutes=LEASE_MINUTES)).replace(microsecond=0).isoformat()


def gh_links() -> tuple[str | None, str | None]:
    run_id = env("GITHUB_RUN_ID")
    if not run_id:
        return None, None
    base = env("GITHUB_SERVER_URL") or "https://github.com"
    return run_id, f"{base}/{env('GITHUB_REPOSITORY')}/actions/runs/{run_id}"


def claim(db: Hrana, run_id: str, debug: bool, only_queued: bool = False, *, sources_only: bool = False) -> tuple[str, int] | None:
    """Claims the requested run, or the user's active run, or a new one. None: nothing to do.

    The scheduled backstop passes only_queued: it picks up a run the website could not
    dispatch, and never starts a new one.
    """
    if sources_only and not run_id:
        return None  # The versioned dispatch contract can only narrow a particular web request.
    gh_id, gh_url = gh_links()
    now = utc_now()
    stmts = []
    if run_id:
        active = db.execute("SELECT * FROM runs WHERE id = ?", (run_id,))
        if not active:
            return None
    else:
        active = db.execute(
            "SELECT * FROM runs WHERE state IN ('queued', 'dispatched', 'running') "
            "ORDER BY created_at LIMIT 1"
        )
        if active and active[0]["state"] == "running" and (active[0]["heartbeat_at"] or "") >= stale_before():
            return None
    claim_stamp, mode_guard, mode_args = "", "", ()
    if active:
        row = active[0]
        mode = row.get("ai_mode", "legacy")  # Pre-0015 workspace only.
        # Only a matching ID + v1 input can claim a protected row. A manual/cron pickup
        # remains a legacy request; it may not commandeer even a source-only run.
        if mode != ("sources_only" if sources_only else "legacy"):
            return None
        if mode == "sources_only" and bool(row["debug"]) != debug:
            return None
        if mode == "sources_only":
            # Independent of job_version: every takeover must prove this claim knows v1.
            claim_stamp = ", source_claim_gen = claim_gen + 1"
        if "ai_mode" in row:
            mode_guard, mode_args = " AND ai_mode = ?", (mode,)
        run_id = active[0]["id"]
        generation = active[0]["claim_gen"]
    elif only_queued:
        return None
    else:
        run_id = str(uuid.uuid4())
        generation = 0
        trigger = "schedule" if env("GITHUB_EVENT_NAME") == "schedule" else "github"
        stmts.append((
            "INSERT INTO runs(id, trigger, state, debug, created_at) "
            "SELECT ?, ?, 'queued', ?, ? WHERE NOT EXISTS "
            "(SELECT 1 FROM runs WHERE state IN ('queued', 'dispatched', 'running')) ON CONFLICT(id) DO NOTHING",
            (run_id, trigger, int(debug), now),
        ))

    # Hrana can replay the entire transaction after commit. Only the winning update
    # records its attempt; a replay must observe that same, still-running generation.
    key = "refresh_claim:" + run_id
    receipt = f"{generation + 1}:{uuid.uuid4().hex}"
    owned = (
        "SELECT claim_gen FROM runs WHERE id = ? AND state = 'running' AND claim_gen = ? "
        "AND EXISTS (SELECT 1 FROM meta WHERE key = ? AND value = ?)",
        (run_id, generation + 1, key, receipt),
    )
    stmts.extend([
        (
            "UPDATE runs SET state = 'running', claim_gen = claim_gen + 1, claimed_at = ?, heartbeat_at = ?, "
            "stage = 'starting', job_version = ?, debug = ?, problem = '', "
            f"gh_run_id = COALESCE(?, gh_run_id), gh_run_url = COALESCE(?, gh_run_url){claim_stamp} "
            "WHERE id = ? AND claim_gen = ? AND (state IN ('queued', 'dispatched') "
            "OR (state = 'running' AND heartbeat_at < ?))" + mode_guard,
            (now, now, JOB_VERSION, int(debug), gh_id, gh_url, run_id, generation, stale_before(), *mode_args),
        ),
        ("INSERT OR REPLACE INTO meta(key, value) SELECT ?, ? WHERE changes() = 1", (key, receipt)),
        (
            "DELETE FROM meta WHERE key GLOB 'refresh_claim:*' "
            "AND key NOT IN (SELECT 'refresh_claim:' || id FROM runs WHERE state = 'running')",
            (),
        ),
        owned,
    ])
    try:
        rows = db.transaction(stmts)[-1]
    except DatabaseError:
        # Even the final acknowledgement can be lost. Never hide an unproven failure.
        rows = db.execute(*owned)
        if not rows:
            raise
    return (run_id, int(rows[0]["claim_gen"])) if rows else None


class Heartbeat:
    def __init__(self, db: Hrana, run_id: str, gen: int, log_text: Callable[[], str] | None = None):
        self.db, self.run_id, self.gen = db, run_id, gen
        self.log_text = log_text
        self.stage = "starting"
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._loop, daemon=True)

    def stmt(self) -> tuple[str, list[Any]]:
        # The private run log rides along with every heartbeat and checkpoint: no extra writes.
        if self.log_text is not None:
            return (
                "UPDATE runs SET heartbeat_at = ?, stage = ?, log = ? WHERE id = ? AND claim_gen = ? AND state = 'running'",
                [utc_now(), self.stage, self.log_text(), self.run_id, self.gen],
            )
        return (
            "UPDATE runs SET heartbeat_at = ?, stage = ? WHERE id = ? AND claim_gen = ? AND state = 'running'",
            [utc_now(), self.stage, self.run_id, self.gen],
        )

    def _loop(self) -> None:
        while not self._stop.wait(HEARTBEAT_SECONDS):
            with contextlib.suppress(Exception):
                self.db.execute(*self.stmt())

    def __enter__(self) -> "Heartbeat":
        self._thread.start()
        return self

    def __exit__(self, *exc: Any) -> None:
        self._stop.set()


def has_log_column(db: Hrana) -> bool:
    """Migration 0006 adds runs.log; a workspace that has not had it yet gets no private log."""
    try:
        db.execute("SELECT log FROM runs LIMIT 0")
        return True
    except DatabaseError:
        return False


def finish(
    db: Hrana, run_id: str, gen: int, state: str, problem: str, sources: dict[str, Any], counts: dict[str, Any],
    log: str | None = None,
) -> None:
    stmts: list[tuple[str, Any]] = [(
        "UPDATE runs SET state = ?, problem = ?, finished_at = ?, stage = 'done', sources_json = ?, counts_json = ? "
        "WHERE id = ? AND claim_gen = ? AND state = 'running'",
        (state, problem[:300], utc_now(), json.dumps(sources), json.dumps(counts), run_id, gen),
    )]
    if log is not None:
        # The Worker bumps the generation on cancellation or lease expiry. A successor
        # finishing with an ordinary failure also has gen + 1, but sets stage to done.
        recent = "SELECT id FROM runs ORDER BY created_at DESC, id DESC LIMIT ?"
        stmts.append((
            "UPDATE runs SET log = ? WHERE id = ? AND (changes() = 1 OR "
            "(claim_gen = ? AND stage <> 'done' AND (state = 'cancelled' OR "
            "(state = 'failed' AND problem = 'The job stopped responding.')) "
            f"AND id IN ({recent})))",
            (log, run_id, gen + 1, LOG_KEEP_RUNS),
        ))
        # Only an authorized log write can prune, including a direct interruption.
        stmts.append((
            "UPDATE runs SET log = '' WHERE changes() = 1 AND log <> '' "
            f"AND state NOT IN ('queued', 'dispatched', 'running') AND id NOT IN ({recent})",
            (LOG_KEEP_RUNS,),
        ))
    db.transaction(stmts)


class Job:
    def __init__(self, db: Hrana, run_id: str, gen: int, log: Log, workdir: Path, keep_log: bool = False):
        self.db, self.run_id, self.gen, self.log, self.work = db, run_id, gen, log, workdir
        self.sources: dict[str, dict[str, str]] = {}
        self.counts: dict[str, int] = {"written": 0, "kept_remote": 0}
        self.google_gen = 0
        self.beat = Heartbeat(db, run_id, gen, log.private.text if keep_log else None)
        self.local = workdir / "workspace.db"
        self.base = workdir / "base.db"
        self.ai_done = True
        self.sources_only = False
        self.initial_days = 0
        self.discover_sources: dict[str, bool] | None = None
        self.configured_jira_hosts: set[str] = set()
        self.jira_skipped = ""

    def guard(self) -> tuple[str, list[Any]]:
        return (
            "(SELECT claim_gen FROM runs WHERE id = ? AND state = 'running') = ? "
            "AND (SELECT generation FROM google_connection WHERE id = 1) = ?",
            [self.run_id, self.gen, self.google_gen],
        )

    def checkpoint(self, stage: str) -> None:
        from jobs.snapshot import write_back

        usage = self.work / "llm_usage.json"
        if usage.exists():
            import sqlite3
            from contextlib import closing

            with closing(sqlite3.connect(self.local)) as conn:
                conn.execute(
                    "INSERT INTO sync_state(key, value) VALUES ('llm_usage_json', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (usage.read_text(encoding="utf-8"),),
                )
                conn.commit()
        cond, args = self.guard()
        self.beat.stage = stage
        started = time.monotonic()
        result = write_back(self.db, self.base, self.local, guard=cond, guard_args=args, heartbeat=self.beat.stmt())
        self.counts["written"] += result.changes
        self.counts["kept_remote"] += sum(result.kept_remote.values())
        self.log.event(run=self.run_id, stage=f"{stage}-saved", written=result.changes, seconds=time.monotonic() - started)

    def stage(self, name: str) -> None:
        self.beat.stage = name
        self.log.event(run=self.run_id, stage=name)
        with contextlib.suppress(Exception):
            self.db.execute(*self.beat.stmt())

    def load_settings(self) -> dict[str, Any]:
        from jobs.settings import build_config

        rows = self.db.execute("SELECT data_json FROM settings WHERE id = 1")
        if not rows:
            raise Stop("failed", "Save your settings on the website before the first refresh.", "settings_missing")
        from jobs.settings import validate

        settings = validate(json.loads(rows[0]["data_json"]), drop_unknown=True)
        self.initial_days = int(settings["collector"]["initial_backfill_days"])
        return build_config(settings, self.work)

    def backfill_days(self, wdb: Any, config: dict[str, Any]) -> int:
        """Days to read back: asked for on the website or GitHub, or the first-run setting."""
        rows = self.db.execute("SELECT backfill_days FROM runs WHERE id = ?", (self.run_id,))
        days = int(rows[0]["backfill_days"] or 0) if rows else 0
        if not self.sources_only and not days and env("BRIEFING_BACKFILL_DAYS").isdigit():
            days = int(env("BRIEFING_BACKFILL_DAYS"))
        if not days:
            done = self.db.execute(
                "SELECT 1 FROM runs WHERE state IN ('succeeded', 'partial') AND id <> ? LIMIT 1", (self.run_id,)
            )
            # A source connected later gets the first-run window once. The marker stops a source
            # that never saves a read position (it keeps failing) from re-reading it every run.
            missing = [
                cursor
                for section, cursor in INITIAL_CURSORS
                if (config.get(section) or {}).get("enabled")
                and not wdb.get_sync_value(cursor)
                and not wdb.get_sync_value(f"initial_backfill:{cursor}")
            ]
            days = self.initial_days if (not done or missing) else 0
            if days:
                for cursor in missing:
                    wdb.set_sync_value(f"initial_backfill:{cursor}", utc_now())
        days = max(0, min(days, MAX_BACKFILL_DAYS))
        self.db.execute(
            "UPDATE runs SET backfill_days = ? WHERE id = ? AND claim_gen = ? AND state = 'running'", (days, self.run_id, self.gen)
        )
        return days

    def connect_google(self, config: dict[str, Any]) -> None:
        from jobs.broker import Broker

        row = self.db.execute("SELECT status, generation, email FROM google_connection WHERE id = 1")
        status = row[0]["status"] if row else "disconnected"
        self.google_gen = int(row[0]["generation"]) if row else 0
        api, key = env("BRIEFING_API_URL"), env("BRIEFING_JOB_KEY")
        problem = ""
        if status != "connected":
            problem = "Connect Google on the website." if status == "disconnected" else "Reconnect Google on the website."
        elif not (api and key):
            problem = "Add BRIEFING_API_URL and BRIEFING_JOB_KEY to the runner repository's secrets."
        if problem:
            for name in GOOGLE:
                section = config["drive_transcripts" if name == "drive" else name]
                if section.get("enabled"):
                    section["enabled"] = False
                    self.sources[name] = {"state": "needs_connection", "detail": problem}
            return
        email = str(row[0]["email"] or "").strip().lower()
        config["auth"]["sync_account"] = ["hosted", email or self.google_gen]
        broker = Broker(api, key)
        cache: list[Any] = []

        def credentials() -> Any:
            if not cache:
                cache.append(broker.credentials())
            return cache[0]

        config["auth"]["broker"] = credentials

    def mark_unconfigured(self, config: dict[str, Any]) -> None:
        from jobs.settings import jira_tokens_by_origin

        if config["github"].get("enabled") and not env("GITHUB_TOKEN"):
            config["github"]["enabled"] = False
            self.sources["github"] = {"state": "not_configured", "detail": "Add BRIEFING_GITHUB_TOKEN to the runner repository's secrets."}

        self.configured_jira_hosts.clear()
        if config["jira"].get("enabled"):
            # Build target list (project-bound sites + optional legacy jira.base_url).
            targets = list(config["jira"].get("targets") or [])
            if not targets and config["jira"].get("base_url"):
                targets = [{
                    "base_url": str(config["jira"]["base_url"]).strip().rstrip("/"),
                    "email": str(config["jira"].get("email") or ""),
                    "project_keys": list(config["jira"].get("project_keys") or []),
                    "handed_off_statuses": list(config["jira"].get("handed_off_statuses") or ["QA"]),
                    "project": "",
                    "token_env": "JIRA_API_TOKEN",
                }]
            tokens = jira_tokens_by_origin()
            has_any_secret = bool(tokens or env("JIRA_API_TOKEN") or env("JIRA_SITES_JSON"))
            if not has_any_secret:
                config["jira"]["enabled"] = False
                self.sources["jira"] = {"state": "not_configured", "detail": "Add JIRA_API_TOKEN (or JIRA_SITES_JSON) to the runner repository's secrets."}
            elif not targets:
                config["jira"]["enabled"] = False
                self.sources["jira"] = {"state": "not_configured", "detail": "Set a Jira site on a project or in Settings."}
            elif not tokens:
                # Token was set without JIRA_SITE (or JIRA_SITES_JSON had no valid https origins).
                config["jira"]["enabled"] = False
                self.sources["jira"] = {
                    "state": "not_configured",
                    "detail": "Add a JIRA_SITE secret (or JIRA_SITES_JSON) to the runner repository with your Jira site address.",
                }
            else:
                authorized: list[dict[str, Any]] = []
                blocked: list[str] = []
                for target in targets:
                    chosen = origin(str(target.get("base_url") or ""))
                    # A missing pin is not a settings removal. Keep the discovery host (including port).
                    if chosen:
                        self.configured_jira_hosts.add(chosen.removeprefix("https://"))
                    if chosen and chosen in tokens:
                        tok, secret_email = tokens[chosen]
                        authorized.append({
                            **target,
                            "token": tok,
                            "email": target.get("email") or secret_email,
                        })
                    else:
                        blocked.append(chosen or "none")
                config["jira"]["targets"] = authorized
                if not authorized:
                    config["jira"]["enabled"] = False
                    pinned_list = ", ".join(sorted(tokens))
                    self.sources["jira"] = {
                        "state": "blocked",
                        "detail": f"The Jira site in Settings ({', '.join(blocked)}) is not in the runner's pinned sites ({pinned_list}); the token was not sent.",
                    }
                elif blocked:
                    self.log.note(f"jira: skipped unpinned site(s) {', '.join(blocked)}; add them to JIRA_SITES_JSON.")

        # Record discovery eligibility before empty-repos disables GitHub sync; Jira stays pinned to runner secrets.
        self.discover_sources = {
            "github": bool(config["github"].get("enabled")),
            "jira": bool(config["jira"].get("enabled")),
        }
        if config["github"].get("enabled") and not config["github"].get("repos"):
            config["github"]["enabled"] = False
            self.sources["github"] = {"state": "not_configured", "detail": "Choose repositories on the website."}

    def prepare_jira_sync(self, config: dict[str, Any]) -> None:
        """After pinning, keep all authorized targets for discovery and identity resolution."""
        from core import jira_identity

        jira = config["jira"]
        if not jira.get("enabled"):
            return
        targets = jira["targets"]
        missing = [t for t in targets if not any(str(k).strip() for k in t.get("project_keys") or [])]
        if not missing:
            return
        hosts = sorted({jira_identity.origin(t["base_url"]).removeprefix("https://") for t in missing})
        self.jira_skipped = f"Skipped targets on {', '.join(hosts)}: set Jira project keys or a project shorthand."
        if len(missing) == len(targets):
            jira["enabled"] = False
            self.sources["jira"] = {"state": "not_configured", "detail": self.jira_skipped}

    def read_source_status(self, db: Any, config: dict[str, Any]) -> None:
        for name in SOURCES:
            if name in self.sources:
                continue
            section = config["drive_transcripts" if name == "drive" else name]
            if not section.get("enabled"):
                self.sources[name] = {"state": "off", "detail": ""}
                continue
            error = db.get_sync_value(f"source_error:{name}") or ""
            if error:
                state = "needs_reconnection" if any(w in error.lower() for w in ("401", "403", "invalid_grant", "reconnect", "refused")) else "failed"
                self.sources[name] = {"state": state, "detail": error[:200]}
            else:
                self.sources[name] = {"state": "ok", "detail": db.get_sync_value(f"source_ok:{name}") or ""}
            if name == "jira" and self.jira_skipped:
                self.sources[name]["detail"] += " · " + self.jira_skipped
        for name, info in self.sources.items():
            self.log.event(run=self.run_id, stage="sync", source=name, state=info["state"], detail=info.get("detail", "") if info["state"] not in ("ok", "off") else "")

    def save_discovered(self, config: dict[str, Any]) -> None:
        from jobs.discover import KINDS, Listing, discover

        enabled = self.discover_sources or {
            source: bool((config.get(source) or {}).get("enabled")) for source in KINDS
        }
        discover_config = {
            **config,
            **{source: {**(config.get(source) or {}), "enabled": enabled.get(source, False)} for source in KINDS},
        }
        found = discover(discover_config)
        stmts: list[tuple[str, list[Any]]] = []
        now = utc_now()
        # A source that is off, or has lost its token, offers nothing.
        for source, kinds in KINDS.items():
            if not enabled.get(source, False):
                for k in kinds:
                    stmts.append(("DELETE FROM discovered_options WHERE kind = ? OR instr(kind, ?) = 1", [k, f"{k}:"]))
            elif source == "jira" and self.configured_jira_hosts:
                # Only site-scoped groups have a known owner; aggregate listings follow normal replacement rules.
                for k in kinds:
                    keep = [f"{k}:{host}" for host in sorted(self.configured_jira_hosts)]
                    placeholders = ", ".join("?" for _ in keep)
                    stmts.append((
                        f"DELETE FROM discovered_options WHERE instr(kind, ?) = 1 AND kind NOT IN ({placeholders})",
                        [f"{k}:", *keep],
                    ))
        for kind, entry in found.items():
            values, complete = (entry.items, entry.complete) if isinstance(entry, Listing) else (entry, True)
            capped = not complete or len(values) > 500
            for value, label in values[:500]:
                stmts.append((
                    "INSERT INTO discovered_options(kind, value, label, found_at, run_id) VALUES (?, ?, ?, ?, ?) "
                    "ON CONFLICT(kind, value) DO UPDATE SET label = excluded.label, found_at = excluded.found_at, run_id = excluded.run_id",
                    [kind, value, label[:200], now, self.run_id],
                ))
            # Only a complete listing replaces the old one: a capped listing keeps earlier entries.
            if not capped:
                stmts.append(("DELETE FROM discovered_options WHERE kind = ? AND run_id <> ?", [kind, self.run_id]))
        if stmts:
            cond, args = self.guard()
            self.db.transaction(stmts, cond, args)
        self.log.event(run=self.run_id, stage="discover", items=len(stmts))

    def run(self) -> str:
        import app
        from core import localtime
        from core.db import WorkspaceDB
        from core.meeting_briefs import build_meeting_briefs
        from core.meeting_links import link_transcripts_to_series
        from core.structured import sync_structured
        from jobs.snapshot import copy, download

        # Read the immutable mode from the *owned generation*, not from workflow hints.
        rows = self.db.execute("SELECT * FROM runs WHERE id = ? AND claim_gen = ? AND state = 'running'",
                               (self.run_id, self.gen))
        if not rows:
            raise GuardFailed("Refresh claim lost")
        mode = rows[0].get("ai_mode", "legacy")
        trigger = str(rows[0].get("trigger") or "web")
        ai_context = "morning" if trigger == "schedule" else "interactive"
        if mode not in ("legacy", "sources_only") or (env("BRIEFING_SOURCES_ONLY_V1") == "true" and mode != "sources_only"):
            raise Stop("needs_update", "Runner does not support this refresh mode.", "unsupported_mode")
        self.sources_only = mode == "sources_only"
        self.stage("settings")
        config = self.load_settings()
        localtime.set_timezone(str(config["user"].get("timezone") or ""))
        self.mark_unconfigured(config)
        self.prepare_jira_sync(config)
        self.connect_google(config)

        self.stage("download")
        started = time.monotonic()
        counts = download(self.db, self.local)
        copy(self.local, self.base)
        self.log.event(run=self.run_id, stage="download", items=sum(counts.values()), seconds=time.monotonic() - started)
        wdb = WorkspaceDB(self.local, self.work / "backups")
        usage = wdb.get_sync_value("llm_usage_json")
        if usage:
            (self.work / "llm_usage.json").write_text(usage, encoding="utf-8")

        days = self.backfill_days(wdb, config)
        since = datetime.now(timezone.utc) - timedelta(days=days) if days else None
        self.counts["backfill_days"] = days
        self.stage("backfill" if days else "sync")
        if days:
            self.log.event(run=self.run_id, stage="backfill", items=days)
        with self.log.engine():
            fresh = app.run_all_syncs(wdb, config, since_dt=since)
            link_transcripts_to_series(wdb)
            sync_structured(wdb, config, fresh)
        self.read_source_status(wdb, config)
        self.checkpoint("sync")
        self.save_discovered(config)

        brief_ai_client: Any = None
        if self.sources_only:
            # Source checkpoint and discovery are complete. Do not enter extraction, token
            # counting or evidence review, even when credentials and backlogs are present.
            self.sources["ai"] = {"state": "off", "detail": "Sync only: AI was not requested."}
        else:
            api_url, job_key = env("BRIEFING_API_URL"), env("BRIEFING_JOB_KEY")
            if not (api_url and job_key):
                self.sources["ai"] = {
                    "state": "not_configured",
                    "detail": "Add BRIEFING_API_URL and BRIEFING_JOB_KEY to the runner repository's secrets, and assign AI presets in Settings.",
                }
                self.ai_done = False
            else:
                from jobs.broker import BrokerError, fetch_ai_routes

                try:
                    resolved = fetch_ai_routes(api_url, job_key, context=ai_context)
                except BrokerError as exc:
                    self.sources["ai"] = {"state": "failed", "detail": str(exc)[:200]}
                    self.log.event(run=self.run_id, stage="ai", state="failed", category="ai_broker", detail=str(exc))
                    self.ai_done = False
                else:
                    stages = resolved.get("stages") if isinstance(resolved, dict) else None
                    has_routes = isinstance(stages, dict) and any(
                        isinstance(v, dict) and bool(v.get("routes")) for v in stages.values()
                    )
                    if not has_routes:
                        self.sources["ai"] = {
                            "state": "not_configured",
                            "detail": "Assign AI presets in Settings → AI connections and presets.",
                        }
                        self.ai_done = False
                    else:
                        self.stage("ai")
                        brief_ai_client = self.extract(wdb, config, fresh, ai_routes=stages, ai_context=ai_context)
        self.stage("briefs")
        with self.log.engine():
            build_meeting_briefs(wdb, config, ai_client=brief_ai_client)
        self.checkpoint("briefs")
        if self.sources_only:
            return "partial" if any(s["state"] not in ("ok", "off") for s in self.sources.values()) else "succeeded"
        if wdb.get_sync_value(REVIEW_PENDING) == "1" and "ai" in self.sources:
            self.sources["ai"]["detail"] += " Evidence review pending."
        failed = [n for n, s in self.sources.items() if s["state"] not in ("ok", "off")]
        return "partial" if failed or not self.ai_done else "succeeded"

    def pending(self, wdb: Any) -> int:
        from core.meeting_progress import pending_count

        summary = wdb.get_status_summary()
        raw = sum(summary["unprocessed_raw"].values())
        extracted = pending_count(summary["transcripts_by_status"])
        transcripts = len(wdb.get_pending_transcripts())
        self.counts["pending_ai"] = raw + extracted
        self.counts["pending_transcripts"] = transcripts
        return raw + extracted + transcripts

    def extract(
        self,
        wdb: Any,
        config: dict[str, Any],
        fresh: set[str],
        *,
        ai_routes: dict[str, Any] | None = None,
        ai_context: str = "interactive",
    ) -> Any:
        """Processes pending transcripts, briefing chunks, and evidence review strictly via assigned AI presets."""
        import app
        from core.extract import PatchError, next_batch
        from core.groups import build_groups
        from core.meeting_progress import WorkKey
        from core.models import DailyLimitReached
        from core.structured import sync_structured
        from jobs.broker import build_stage_client

        retries = int(config["llm"].get("max_validation_retries", 2))
        counter = app.make_counter(config)
        routes = ai_routes or {}
        exhausted: set[tuple[str, str]] = set()
        transcript_client = build_stage_client(
            routes.get("transcript_extraction"), counter, register_secret=register_secret, exhausted=exhausted
        )
        extract_client = build_stage_client(
            routes.get("task_note_extraction"), counter, register_secret=register_secret, exhausted=exhausted
        )
        review_client = build_stage_client(
            routes.get("evidence_review"), counter, register_secret=register_secret, exhausted=exhausted
        )

        def describe(client: Any) -> str:
            if client is None:
                return "unassigned"
            names = " -> ".join(c.spec.name for c in client.clients)
            return f"{client.preset_name} [{names}]" if client.preset_name else f"[{names}]"

        self.log.note(
            f"ai-presets ({ai_context}): transcript={describe(transcript_client)}, "
            f"extraction={describe(extract_client)}, review={describe(review_client)}"
        )

        active_clients = [c for c in (transcript_client, extract_client, review_client) if c is not None]
        if not active_clients:
            self.ai_done = False
            self.pending(wdb)
            self.sources["ai"] = {
                "state": "not_configured",
                "detail": "Assign AI presets in Settings → AI connections and presets.",
            }
            return
        if all(not c.has_quota() for c in active_clients):
            self.ai_done = False
            self.pending(wdb)
            self.sources["ai"] = {"state": "quota", "detail": "Today's model allowance is used up; the work waits for the next run."}
            return
        chunks_done = rejected = too_large = 0
        unassigned_stages: list[str] = []

        def oversized(message: str) -> None:
            nonlocal too_large
            too_large += 1
            print(message)  # Private engine log; only a count/remedy reaches run status.

        try:
            with self.log.engine():
                pending = wdb.get_pending_transcripts()
                transcript_quota = False
                if transcript_client is None:
                    if pending:
                        unassigned_stages.append("Transcript extraction")
                elif not transcript_client.has_quota():
                    transcript_quota = True
                else:
                    try:
                        app.extract_pending_transcripts(pending, config, wdb, transcript_client, retries)
                    except DailyLimitReached:
                        # A provider limit need not be reflected in the local counter.
                        transcript_quota = True
            unfinished = len(wdb.get_pending_transcripts())
            self.log.event(run=self.run_id, stage="transcripts", items=len(pending), pending=unfinished)
            self.checkpoint("transcripts")
            review_pending = wdb.get_sync_value(REVIEW_PENDING) == "1"
            if env("BRIEFING_SKIP_BRIEFING").lower() == "true":
                if transcript_quota and unfinished:
                    raise DailyLimitReached
                left = self.pending(wdb)
                self.ai_done = left == 0 and not review_pending and not unassigned_stages
                self.sources["ai"] = {
                    "state": "ok" if self.ai_done else "partial",
                    "detail": (
                        f"Transcripts extracted; {left} item(s) left for manual briefing."
                        if left
                        else "Transcripts extracted."
                    ),
                }
                return

            if extract_client is None:
                if self.pending(wdb) - unfinished > 0:
                    unassigned_stages.append("Task and note extraction")
            elif not extract_client.has_quota():
                self.pending(wdb)
                if review_pending or self.counts["pending_ai"] or (transcript_quota and unfinished):
                    raise DailyLimitReached
                self.ai_done = not unfinished and not unassigned_stages
                self.sources["ai"] = {
                    "state": "ok" if self.ai_done else "partial",
                    "detail": f"{unfinished} transcript(s) could not be extracted." if unfinished else "No briefing work pending.",
                }
                return
            else:
                spec = extract_client.spec
                tried: set[WorkKey] = set()
                while True:
                    budget_error: ValueError | None = None
                    with self.log.engine():
                        groups = build_groups(wdb, exclude=tried)
                        try:
                            budget = app.chunk_budget(wdb, config, spec)
                        except ValueError as exc:
                            budget_error = exc
                        else:
                            batch = next_batch(
                                wdb, config, groups, budget, spec.chunk_output,
                                limit=spec.chunk_input, count_tokens=extract_client.count_tokens,
                                attempted=tried, oversized=oversized,
                            )
                            if batch is None:
                                break
                            # Arm before any extraction write: a retry can salvage progress
                            # before raising, and a large checkpoint can split across writes.
                            if not review_pending:
                                wdb.set_sync_value(REVIEW_PENDING, "1")
                                self.checkpoint("review-pending")
                                review_pending = True
                            _, prompt = batch
                            try:
                                app.process_chunk(prompt, config, wdb, extract_client, retries)
                            except PatchError:
                                # Nothing usable in the reply: its items stay pending for the next run.
                                rejected += 1
                    if budget_error is not None:
                        self.ai_done = False
                        self.sources["ai"] = {
                            "state": "failed",
                            "detail": "Chunk too small for the open tasks. Raise chunk.input_tokens or close older tasks.",
                        }
                        self.log.event(run=self.run_id, stage="ai", state="failed", category="chunk_too_small")
                        self.checkpoint("ai-stopped")
                        self.pending(wdb)
                        return
                    chunks_done += 1
                    self.log.event(run=self.run_id, stage="chunk", items=chunks_done)
                    self.checkpoint("chunk")

            with self.log.engine():
                sync_structured(wdb, config, fresh)
                if review_pending:
                    if review_client is None:
                        unassigned_stages.append("Evidence review")
                    elif not review_client.has_quota():
                        raise DailyLimitReached
                    elif app.review_open(config, wdb, review_client):
                        wdb.set_sync_value(REVIEW_PENDING, "0")
            self.checkpoint("review")
        except DailyLimitReached:
            self.ai_done = False
            self.checkpoint("quota")
            left = self.pending(wdb)
            self.sources["ai"] = {
                "state": "quota",
                "detail": f"Today's model allowance ran out after {chunks_done} chunk(s)."
                          + (f" {left} item(s) wait for the next run." if left else ""),
            }
            return
        except RuntimeError as exc:
            # The model failed after its own retries, e.g. a 503 during high demand. What was
            # synced and extracted so far is kept; the rest stays pending for the next run.
            self.ai_done = False
            self.sources["ai"] = {"state": "failed", "detail": f"Model unavailable, the rest waits for the next run: {first_line(exc)[:150]}"}
            self.log.event(run=self.run_id, stage="ai", state="failed", category="model_unavailable", detail=str(exc))
            self.checkpoint("ai-stopped")
            self.pending(wdb)
            return
        self.pending(wdb)
        problems = []
        if unassigned_stages:
            problems.append(f"No preset assigned for {', '.join(unassigned_stages)}")
        if too_large:
            problems.append(f"{too_large} meeting statement(s) exceed the chunk budget; raise the token limit or shorten the extraction")
        if rejected:
            problems.append(f"{rejected} chunk(s) had no usable reply")
        if wdb.get_sync_value(REVIEW_PENDING) == "1" and "Evidence review" not in unassigned_stages:
            problems.append("Evidence review had an incomplete or unusable reply")
        if self.counts["pending_ai"]:
            problems.append(f"{self.counts['pending_ai']} item(s) still pending")
        if unfinished:
            reason = "reached the daily model limit" if transcript_quota else "could not be extracted"
            problems.append(f"{unfinished} transcript(s) {reason}")
        if problems:
            self.ai_done = False
            state = "quota" if transcript_quota and unfinished else "partial"
            self.sources["ai"] = {"state": state, "detail": "; ".join(problems) + ". They wait for the next run."}
        else:
            self.sources["ai"] = {"state": "ok", "detail": f"{chunks_done} chunk(s)"}
        for candidate in (review_client, extract_client):
            if candidate is not None and candidate.has_quota():
                return candidate
        return None


def check_version(db: Hrana) -> int:
    rows = db.execute("SELECT value FROM meta WHERE key = 'min_job_version'")
    return int(rows[0]["value"]) if rows else 1


def _main(debug: bool, log: Log, started: float) -> int:
    url, token = env("TURSO_DATABASE_URL"), env("TURSO_AUTH_TOKEN")
    if not (url and token):
        log.event(stage="start", state="failed", category="database_secrets_missing")
        return 1
    db = Hrana(url, token)
    run_id = env("BRIEFING_RUN_ID")
    if run_id and not re.fullmatch(r"[0-9a-f-]{36}", run_id):
        log.event(stage="start", state="failed", category="bad_run_id")
        return 1
    mode_flag = env("BRIEFING_SOURCES_ONLY_V1")
    if mode_flag not in ("", "true", "false") or (mode_flag == "true" and not run_id):
        log.event(stage="start", state="failed", category="bad_mode")
        return 1
    try:
        required = check_version(db)
        claimed = claim(db, run_id, debug, only_queued=env("GITHUB_EVENT_NAME") == "schedule", sources_only=mode_flag == "true")
    except Exception as exc:
        log.event(stage="claim", state="failed", category=category(exc))
        return 1
    if claimed is None:
        log.event(stage="claim", state="nothing_to_do")
        return 0
    run_id, gen = claimed
    log.event(run=run_id, stage="claim", state="running", version=JOB_VERSION)
    keep_log = has_log_column(db)
    if required > JOB_VERSION:
        finish(db, run_id, gen, "needs_update", "Update your fork (Sync fork on GitHub), then refresh again.", {}, {})
        log.event(run=run_id, stage="version", state="needs_update", category="outdated_fork")
        return 1
    with tempfile.TemporaryDirectory(prefix="briefing-") as tmp:
        job = Job(db, run_id, gen, log, Path(tmp), keep_log)
        with job.beat:
            try:
                state = job.run()
                problem = ""
            except Exception as exc:
                state = exc.state if isinstance(exc, Stop) else "failed"
                problem = exc.problem if isinstance(exc, Stop) else first_line(exc)
                log.event(run=run_id, stage=job.beat.stage, state=state, category=category(exc), detail=problem)
                if not isinstance(exc, Stop):
                    import traceback

                    log.note("".join(traceback.format_exception(exc)[-6:]))
                    if debug:
                        traceback.print_exc()
        try:
            finish(db, run_id, gen, state, problem, job.sources, job.counts, log.private.text() if keep_log else None)
        except Exception as exc:
            log.event(run=run_id, stage="finish", state="failed", category=category(exc))
            return 1
    log.event(run=run_id, stage="done", state=state, seconds=time.monotonic() - started, written=job.counts["written"])
    return 0 if state in ("succeeded", "partial") else 1


def main(argv: list[str] | None = None) -> int:
    debug = env("BRIEFING_DEBUG").lower() == "true"
    log = Log(debug)
    started = time.monotonic()
    with log.engine():
        try:
            return _main(debug, log, started)
        except Exception as exc:
            log.event(stage="main", state="failed", category=category(exc))
            if debug:
                import traceback

                traceback.print_exc()
            return 1


if __name__ == "__main__":
    sys.exit(main())
