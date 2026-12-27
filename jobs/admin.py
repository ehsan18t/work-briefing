"""Owner tools for the demo: databases, migrations, provisioning and the one-time import.

Reads TURSO_ORG and TURSO_API_TOKEN (a Turso platform token) from .env. Secrets it creates are
written to files you name, never printed.

  python -m jobs.admin migrate                      control + every workspace database
  python -m jobs.admin provision EMAIL "NAME"       a workspace database and user row
  python -m jobs.admin import EMAIL --db workspace.db --config config.yaml
  python -m jobs.admin session EMAIL --out FILE     a website session token, for testing
  python -m jobs.admin job-key EMAIL --out FILE     rotate the job key
  python -m jobs.admin db-token EMAIL --out FILE    a token for one workspace database
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import secrets
import shutil
import sqlite3
import sys
import tempfile
import urllib.error
import urllib.request
import uuid
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import yaml

from jobs import migrate, snapshot
from jobs.hrana import GuardFailed, Hrana, utc_now
from jobs.settings import import_config, validate

CONTROL = "wb-control"
GROUP = "briefing"


def load_env() -> tuple[str, str]:
    try:
        from dotenv import load_dotenv

        load_dotenv()
    except ImportError:
        pass
    org, token = os.environ.get("TURSO_ORG", "").strip(), os.environ.get("TURSO_API_TOKEN", "").strip()
    if not (org and token):
        sys.exit("Set TURSO_ORG and TURSO_API_TOKEN in .env.")
    return org, token


class Platform:
    def __init__(self) -> None:
        self.org, self.token = load_env()

    def call(self, method: str, path: str, body: Any = None) -> dict[str, Any]:
        req = urllib.request.Request(
            f"https://api.turso.tech/v1/organizations/{self.org}{path}",
            data=json.dumps(body).encode() if body is not None else None,
            method=method,
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                return json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as exc:
            raise SystemExit(f"Turso platform API: HTTP {exc.code} on {method} {path.split('?')[0]}") from None

    def database(self, name: str) -> str | None:
        try:
            data = self.call("GET", f"/databases/{name}")
        except SystemExit:
            return None
        return "https://" + data["database"]["Hostname"]

    def create(self, name: str) -> str:
        data = self.call("POST", "/databases", {"name": name, "group": GROUP})
        return "https://" + data["database"]["Hostname"]

    def group_db(self, url: str) -> Hrana:
        jwt = self.call("POST", f"/groups/{GROUP}/auth/tokens?expiration=1d&authorization=full-access")["jwt"]
        return Hrana(url, jwt)

    def db_token(self, name: str) -> str:
        return self.call("POST", f"/databases/{name}/auth/tokens?expiration=never&authorization=full-access")["jwt"]


def control(p: Platform) -> Hrana:
    url = p.database(CONTROL) or p.create(CONTROL)
    return p.group_db(url)


def user_row(ctl: Hrana, email: str) -> dict[str, Any]:
    rows = ctl.execute("SELECT * FROM users WHERE email = ?", (email.lower(),))
    if not rows:
        raise SystemExit(f"No user {email}. Run provision first.")
    return rows[0]


def cmd_migrate(p: Platform, _args: argparse.Namespace) -> None:
    ctl = control(p)
    print("control:", migrate.apply(ctl, "control") or "up to date")
    for row in ctl.execute("SELECT db_name, db_url FROM users"):
        print(f"{row['db_name']}:", migrate.apply(p.group_db(row["db_url"]), "workspace") or "up to date")


def cmd_provision(p: Platform, args: argparse.Namespace) -> None:
    ctl = control(p)
    migrate.apply(ctl, "control")
    if ctl.execute("SELECT 1 FROM users WHERE email = ?", (args.email.lower(),)):
        print("Already provisioned.")
        return
    uid = str(uuid.uuid4())
    name = f"wb-u-{uid[:8]}"
    url = p.create(name)
    ws = p.group_db(url)
    migrate.apply(ws, "workspace")
    settings = validate({"user": {"name": args.name, "email": args.email}})
    ws.execute(
        "INSERT OR IGNORE INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, ?)",
        (json.dumps(settings), utc_now()),
    )
    ctl.execute(
        "INSERT INTO users(id, email, google_sub, name, db_name, db_url, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)",
        (uid, args.email.lower(), args.name, name, url, utc_now()),
    )
    print(f"Provisioned {name}.")


def _import_clashes(dst: sqlite3.Connection, src: sqlite3.Connection) -> list[str]:
    """Check task IDs and sources, note IDs and patch IDs for conflicting identities."""
    clashes: list[str] = []
    dst_tasks = {
        r[0]: (r[1], r[2], r[3])
        for r in dst.execute("SELECT id, source_id, created_at, title FROM tasks")
    }
    dst_sources = {source: tid for tid, (source, _, _) in dst_tasks.items() if source is not None}
    for tid, source_id, created_at, title in src.execute("SELECT id, source_id, created_at, title FROM tasks"):
        if source_id in dst_sources and dst_sources[source_id] != tid:
            clashes.append(f"tasks sharing source_id: remote={dst_sources[source_id]}, local={tid}")
            continue
        existing = dst_tasks.get(tid)
        if existing is not None and existing != (source_id, created_at, title):
            clashes.append(f"tasks {tid}: remote={existing[2]!r}, local={title!r}")
    dst_notes = {
        r[0]: (r[1], r[2], r[3])
        for r in dst.execute("SELECT id, type, first_seen, title FROM notes")
    }
    for nid, kind, first_seen, title in src.execute("SELECT id, type, first_seen, title FROM notes"):
        existing = dst_notes.get(nid)
        if existing is not None and existing != (kind, first_seen, title):
            clashes.append(f"notes {nid}: remote={existing[2]!r}, local={title!r}")
    # Probe by primary key rather than holding the entire patch history in memory.
    patches = "SELECT id, batch_id, applied_at, backup_path, patch_yaml, summary_json FROM patch_logs"
    for patch in src.execute(patches):
        existing = dst.execute(patches + " WHERE id = ?", (patch[0],)).fetchone()
        if existing is not None and tuple(existing) != tuple(patch):
            clashes.append(f"patch_logs {patch[0]}")
    return clashes


def cmd_import(p: Platform, args: argparse.Namespace) -> None:
    """Copies the local database and config into the user's workspace. Safe to run twice."""
    from core.db import WorkspaceDB

    ctl = control(p)
    user = user_row(ctl, args.email)
    ws = p.group_db(user["db_url"])
    settings = None
    if args.config:
        deny_config = "Import stopped: use Settings in the web app to replace settings for an enrolled hosted workspace."
        enrollment_schema = "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ai_hosted_workspace_enrollment'"
        has_enrollment = bool(ws.execute(enrollment_schema))
        # Control can still hold authority if a Workspace mirror has been removed.
        tracked = ctl.execute(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name IN "
            "('ai_hosted_installations','ai_transcript_owner_heads','ai_hosted_google_bindings')"
        )
        for table in ("ai_hosted_installations", "ai_transcript_owner_heads", "ai_hosted_google_bindings"):
            if any(row["name"] == table for row in tracked) and ctl.execute(
                f"SELECT 1 FROM {table} t JOIN ai_runtime_workspaces w USING(workspace_id) WHERE w.owner_id=? LIMIT 1",
                (user["id"],),
            ):
                raise SystemExit(deny_config)
        if has_enrollment and ws.execute("SELECT 1 FROM ai_hosted_workspace_enrollment LIMIT 1"):
            raise SystemExit(deny_config)
        config_guard = ("NOT EXISTS(SELECT 1 FROM ai_hosted_workspace_enrollment)" if has_enrollment
                        else f"NOT EXISTS({enrollment_schema})")
        settings = import_config(yaml.safe_load(Path(args.config).read_text(encoding="utf-8")))
        # Known conflicts stop before unrelated engine import work. The DB trigger repeats
        # this at the actual settings write in case the first monetary write raced the import.
        policy = ws.execute(
            "SELECT currency, default_target, (default_target IS NOT 0 OR EXISTS (SELECT 1 FROM money_currency_lock)) AS locked "
            "FROM money_currency_settings"
        )[0]
        if policy["locked"] and policy["currency"] != settings["money"]["currency"]:
            if policy["currency"] is None or policy["default_target"] is None:
                raise SystemExit("Import stopped: the existing Money unit or savings target is unverified. Review a workspace backup first.")
            raise SystemExit("Import stopped: Money records or a saved savings target lock the base currency. "
                             "Keep the original currency in the config, or omit --config.")
        if (policy["currency"] == settings["money"]["currency"]
                and policy["default_target"] != settings["money"]["default_monthly_savings_minor"]):
            state = ws.execute("SELECT inconsistent, unknown_targets FROM money_currency_status")[0]
            if policy["default_target"] is None or state["inconsistent"] or state["unknown_targets"]:
                raise SystemExit("Import stopped: the default savings amount cannot change while Money history "
                                 "has an unverified currency. Review a workspace backup first.")
    with tempfile.TemporaryDirectory(prefix="briefing-import-") as tmp:
        work = Path(tmp)
        source = work / "source.db"
        shutil.copyfile(args.db, source)
        before = counts(source)
        # Opening it runs the engine's own migration, exactly as the CLI would.
        WorkspaceDB(source, work / "backups")
        after = counts(source)
        local, base = work / "local.db", work / "base.db"
        snapshot.download(ws, local, require_idle=True)
        snapshot.copy(local, base)
        with closing(sqlite3.connect(local)) as dst, closing(sqlite3.connect(source)) as src:
            # Selective import overlays the download, so a missing source marker
            # would otherwise inherit the destination epoch with stale RSVP changes.
            if src.execute(snapshot.CALENDAR_EPOCH).fetchone() != dst.execute(snapshot.CALENDAR_EPOCH).fetchone():
                raise SystemExit("Import stopped: the calendar account does not match. Keep the source and pull a fresh copy.")
            clashes = _import_clashes(dst, src)
            if clashes:
                shown = "\n  ".join(clashes[:20])
                more = f"\n  ... and {len(clashes) - 20} more" if len(clashes) > 20 else ""
                raise SystemExit(f"Import stopped: conflicting IDs already exist in the workspace:\n  {shown}{more}")
            for table in snapshot.ENGINE_TABLES:
                dst_cols = [r[1] for r in dst.execute(f'PRAGMA table_info("{table}")')]
                src_cols = {r[1] for r in src.execute(f'PRAGMA table_info("{table}")')}
                if table in snapshot.OPTIONAL_ENGINE_TABLES and (not dst_cols or not src_cols):
                    continue
                cols = [c for c in dst_cols if c in src_cols]
                pk, _ = snapshot._pk(dst, table)
                where = " WHERE key <> 'calendar_epoch'" if table == "sync_state" else ""
                rows = src.execute(f'SELECT {", ".join(cols)} FROM "{table}"{where}').fetchall()
                # Only the local columns are replaced: hosted ones such as planned_date are kept.
                sets = ", ".join(f'"{c}" = excluded."{c}"' for c in cols if c != pk)
                dst.executemany(
                    f'INSERT INTO "{table}" ({", ".join(cols)}) VALUES ({", ".join("?" for _ in cols)}) '
                    f'ON CONFLICT("{pk}") DO UPDATE SET {sets}',
                    rows,
                )
            usage = Path(args.usage)
            if usage.exists():
                dst.execute(
                    "INSERT OR REPLACE INTO sync_state(key, value) VALUES ('llm_usage_json', ?)",
                    (usage.read_text(encoding="utf-8"),),
                )
            dst.commit()
        result = snapshot.write_back(ws, base, local, require_idle=True)
        if settings is not None:
            # Enrollment can race the preflight. The Workspace transaction must not
            # import config over a hosted owner head even in that case.
            try:
                ws.transaction([(
                    "INSERT INTO settings(id, version, data_json, updated_at) VALUES (1, 1, ?, ?) "
                    "ON CONFLICT(id) DO UPDATE SET version = settings.version + 1, data_json = excluded.data_json, "
                    "updated_at = excluded.updated_at WHERE settings.data_json <> excluded.data_json",
                    (json.dumps(settings), utc_now()),
                )], guard=config_guard)
            except GuardFailed:
                raise SystemExit(deny_config) from None
        remote_tables = {
            r["name"] for r in ws.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        }
        remote = {
            t: ws.execute(f'SELECT count(*) AS n FROM "{t}"')[0]["n"]
            for t in snapshot.ENGINE_TABLES
            if t not in snapshot.OPTIONAL_ENGINE_TABLES or t in remote_tables
        }
    print("local rows before the engine migration:", before)
    print("local rows after:", after)
    print("written:", result.written or "nothing (already imported)")
    print("remote rows:", remote)
    mismatched = {t: (after.get(t), remote[t]) for t in remote if t != "sync_state" and after.get(t) != remote[t]}
    print("count check:", "OK" if not mismatched else f"MISMATCH {mismatched}")


def counts(path: Path) -> dict[str, int]:
    with closing(sqlite3.connect(path)) as conn:
        names = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        return {t: conn.execute(f'SELECT count(*) FROM "{t}"').fetchone()[0] for t in snapshot.ENGINE_TABLES if t in names}


def write_secret(path: str, value: str) -> None:
    Path(path).write_text(value, encoding="utf-8")
    print(f"Written to {path}.")


def cmd_session(p: Platform, args: argparse.Namespace) -> None:
    ctl = control(p)
    user = user_row(ctl, args.email)
    token = "wbs_" + secrets.token_urlsafe(32)
    expires = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
    ctl.execute(
        "INSERT INTO sessions(hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
        (hashlib.sha256(token.encode()).hexdigest(), user["id"], utc_now(), expires),
    )
    write_secret(args.out, token)


def cmd_job_key(p: Platform, args: argparse.Namespace) -> None:
    ctl = control(p)
    user = user_row(ctl, args.email)
    key = "wbj_" + secrets.token_urlsafe(32)
    ctl.execute(
        "UPDATE users SET job_key_hash = ?, job_key_at = ? WHERE id = ?",
        (hashlib.sha256(key.encode()).hexdigest(), utc_now(), user["id"]),
    )
    write_secret(args.out, key)


def cmd_db_token(p: Platform, args: argparse.Namespace) -> None:
    ctl = control(p)
    user = user_row(ctl, args.email)
    ctl.execute("UPDATE users SET db_token_at = ? WHERE id = ?", (utc_now(), user["id"]))
    write_secret(args.out, p.db_token(user["db_name"]))
    print("Database URL:", user["db_url"].replace("https://", "libsql://"))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("migrate").set_defaults(func=cmd_migrate)
    p = sub.add_parser("provision")
    p.add_argument("email")
    p.add_argument("name")
    p.set_defaults(func=cmd_provision)
    p = sub.add_parser("import")
    p.add_argument("email")
    p.add_argument("--db", default="workspace.db")
    p.add_argument("--config", default="config.yaml")
    p.add_argument("--usage", default="llm_usage.json")
    p.set_defaults(func=cmd_import)
    for name, func in (("session", cmd_session), ("job-key", cmd_job_key), ("db-token", cmd_db_token)):
        p = sub.add_parser(name)
        p.add_argument("email")
        p.add_argument("--out", required=True)
        p.set_defaults(func=func)
    args = parser.parse_args()
    args.func(Platform(), args)


if __name__ == "__main__":
    main()
