"""Read floors, distinct from the cursors that attest to a completed Google collection."""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timedelta
from typing import Any

from core.db import WorkspaceDB


def chat_since(db: WorkspaceDB, since: datetime | None, now: datetime) -> datetime:
    if since is not None:
        return since
    saved = db.get_sync_value("last_sync_chat")
    return datetime.fromisoformat(saved) - timedelta(minutes=5) if saved else now - timedelta(days=2)


def drive_floors(db: WorkspaceDB, since: datetime | None, now: datetime) -> tuple[datetime, datetime]:
    """Changed files, then the wider window for newly shared/missing files only."""
    if since is not None:
        return since, since
    saved = db.get_sync_value("last_sync_drive")
    if not saved:
        initial = now - timedelta(days=7)
        return initial, initial
    changed = datetime.fromisoformat(saved) - timedelta(hours=1)
    return changed, min(changed, now - timedelta(days=3))


def calendar_since(config: dict[str, Any], since: datetime | None, now: datetime) -> datetime:
    if since is not None:
        return since
    days = int((config.get("calendar") or {}).get("lookback_days", 3))
    drive = config.get("drive_transcripts") or {}
    if drive.get("enabled", True) and drive.get("include_calendar_attachments", True):
        days = max(days, 3)
    return now - timedelta(days=days)


class ReadWindows:
    """Remember the earliest unfinished request, even with no cursor or after an explicit backfill."""

    def __init__(self, db: WorkspaceDB, config: dict[str, Any]):
        self.db = db
        auth = config.get("auth") or {}
        # The hosted collector knows the connected account, which need not be the configured user.
        # In particular, an older Worker may not yet clear our new keys when switching accounts.
        identity = auth.get("sync_account") or [
            "local", str((config.get("user") or {}).get("email") or "").strip().lower(),
            str(auth.get("token_file") or ""),
        ]
        self.scope = hashlib.sha256(json.dumps(identity).encode()).hexdigest()

    def begin(self, source: str, *floors: datetime) -> tuple[datetime, ...]:
        key = f"pending_google:{source}"
        raw = self.db.get_sync_value(key)
        if raw:
            saved = json.loads(raw)
            if saved["account"] == self.scope:
                floors = tuple(
                    min(floor, datetime.fromisoformat(prior))
                    for floor, prior in zip(floors, saved["floors"], strict=True)
                )
        record = json.dumps({"account": self.scope, "floors": [f.isoformat() for f in floors]})
        if raw != record:
            self.db.set_sync_value(key, record)
        return floors

    def complete(self, source: str) -> None:
        self.db.set_sync_value(f"pending_google:{source}", "")
