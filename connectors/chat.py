from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from typing import Any

from googleapiclient.errors import HttpError

from connectors.google_windows import chat_since
from connectors.rate_limit import GoogleReadIncomplete, QuotaPacer, execute_with_retry
from core.db import WorkspaceDB, utc_now_iso

CHANNEL_ROLE_ORDER = ("work", "announcement", "info", "learning", "general")


def _to_rfc3339_z(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso(ts: str | None) -> datetime | None:
    if not ts:
        return None
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return None


def _clean_space_name(display_name: str = "", container_label: str = "") -> str:
    clean = display_name.strip()
    if not clean and container_label:
        for suffix in (" (SPACE)", " (GROUP_CHAT)", " (DIRECT_MESSAGE)"):
            if container_label.endswith(suffix):
                clean = container_label[: -len(suffix)].strip()
                break
        else:
            clean = container_label.strip()
    return clean


def _matches_entry(entry: str, clean_lower: str, id_lower: str, *, exact: bool) -> bool:
    e = str(entry).strip().lower()
    if not e:
        return False
    if exact:
        return e == clean_lower or (bool(id_lower) and e == id_lower)
    return bool(clean_lower) and e in clean_lower


def resolve_chat_project(
    chat_cfg: dict[str, Any],
    *,
    display_name: str = "",
    space_id: str = "",
    container_label: str = "",
) -> str | None:
    """Returns the project shorthand bound to a Chat Space or Group Chat, if any."""
    project_spaces = chat_cfg.get("project_spaces") or {}
    if not project_spaces:
        return None
    clean_lower = _clean_space_name(display_name, container_label).lower()
    id_lower = space_id.strip().lower()
    for exact in (True, False):
        for proj, entries in project_spaces.items():
            for entry in entries or []:
                if _matches_entry(entry, clean_lower, id_lower, exact=exact):
                    return str(proj)
    return None


def resolve_chat_role(
    chat_cfg: dict[str, Any],
    *,
    space_type: str | None = None,
    display_name: str = "",
    space_id: str = "",
    container_label: str = "",
) -> str | None:
    """
    Resolves a Google Chat Space / DM / Group Chat to its configured role:
      - 'dm' (controlled by include_dms)
      - 'work' if bound to a project via chat.project_spaces (works for Spaces & Group Chats)
      - 'work' / 'general' / 'announcement' / 'info' / 'learning' if listed in chat.channels
      - 'group' for other Group Chats when include_group_chats is True
      - None otherwise (skip scanning)
    Works on both live Chat API space dicts and stored SQLite `container` labels.
    """
    include_dms = bool(chat_cfg.get("include_dms", True))
    include_groups = bool(chat_cfg.get("include_group_chats", True))

    if (
        space_type == "DIRECT_MESSAGE"
        or container_label.startswith("DIRECT_MESSAGE:")
        or container_label.endswith("(DIRECT_MESSAGE)")
    ):
        return "dm" if include_dms else None

    if resolve_chat_project(
        chat_cfg, display_name=display_name, space_id=space_id, container_label=container_label
    ):
        return "work"

    clean_lower = _clean_space_name(display_name, container_label).lower()
    id_lower = space_id.strip().lower()

    channels = chat_cfg.get("channels") or {}
    # Pass 1: exact match on displayName or space resource ID (spaces/XXXX)
    for role in CHANNEL_ROLE_ORDER:
        for entry in channels.get(role) or []:
            if _matches_entry(entry, clean_lower, id_lower, exact=True):
                return role

    # Pass 2: case-insensitive substring fallback (e.g., "team standup" matches "Team standup 🖥️")
    for role in CHANNEL_ROLE_ORDER:
        for entry in channels.get(role) or []:
            if _matches_entry(entry, clean_lower, id_lower, exact=False):
                return role

    if (
        space_type == "GROUP_CHAT"
        or container_label.startswith("GROUP_CHAT:")
        or container_label.endswith("(GROUP_CHAT)")
    ):
        return "group" if include_groups else None

    return None


def load_chat_users(db: WorkspaceDB, config: dict[str, Any]) -> dict[str, str]:
    users = json.loads(db.get_sync_value("chat_users") or "{}")
    return users | dict(config.get("chat", {}).get("user_name_overrides") or {})


def save_chat_users(db: WorkspaceDB, config: dict[str, Any], seen: dict[str, str]) -> None:
    db.set_sync_value("chat_users", json.dumps(load_chat_users(db, config) | seen))


def chat_space_id(source_key: str) -> str:
    return source_key.removeprefix("chat:").split("/messages/", 1)[0]


def _resolve_sender(
    msg: dict[str, Any], overrides: dict[str, str], unknown_ids: set[str]
) -> str:
    sender = msg.get("sender") or {}
    user_resource = sender.get("name", "")
    if user_resource in overrides:
        return overrides[user_resource]
    if sender.get("displayName"):
        return sender["displayName"]
    if user_resource:
        unknown_ids.add(user_resource)
        return user_resource
    return "unknown_sender"


def _space_label(space: dict[str, Any]) -> str:
    stype = space.get("spaceType", "SPACE")
    display = (space.get("displayName") or "").strip()
    short_id = space.get("name", "").split("/")[-1]
    return f"{display} ({stype})" if display else f"{stype}:{short_id}"


def _format_message_payload(
    msg: dict[str, Any],
    space_lbl: str,
    channel_role: str,
    overrides: dict[str, str],
    unknown_ids: set[str],
    project: str | None = None,
) -> dict[str, Any]:
    text = (msg.get("formattedText") or msg.get("text") or "").strip()
    attachments = [
        att.get("contentName") or att.get("name", "attachment")
        for att in (msg.get("attachment") or [])
    ]
    payload: dict[str, Any] = {
        "space": space_lbl,
        "channel_role": channel_role,
        "sender": _resolve_sender(msg, overrides, unknown_ids),
        "text": text,
    }
    if msg.get("lastUpdateTime"):
        # Preserve the provider event, not our fetch time: an edit can introduce a new ask.
        payload["edited_at"] = msg["lastUpdateTime"]
    if project:
        payload["project"] = project
    if attachments:
        payload["attachments"] = attachments
    return payload


def _remember_observed_edit(db: WorkspaceDB, key: str, edited_at: str, tokens: tuple[str, ...]) -> None:
    # A pre-upgrade reader hashed lastUpdateTime but didn't store it. If we actually
    # read the same version again, enrich just its metadata (not queue/export flags).
    with db.connect() as conn:
        marks = ",".join("?" for _ in tokens)
        conn.execute(f"UPDATE raw_items SET payload_json=json_set(payload_json, '$.edited_at', ?) WHERE source_key=? "
                     f"AND modified_token IN ({marks}) AND json_extract(payload_json, '$.edited_at') IS NULL",
                     (edited_at, key, *tokens))


def _fetch_and_store_thread_root(
    service: Any,
    pacer: QuotaPacer,
    db: WorkspaceDB,
    space_name: str,
    space_lbl: str,
    channel_role: str,
    thread_id: str,
    overrides: dict[str, str],
    unknown_ids: set[str],
) -> None:
    try:
        resp = execute_with_retry(
            lambda: service.spaces()
            .messages()
            .list(parent=space_name, filter=f'thread.name = "{thread_id}"', pageSize=2)
            .execute(),
            pacer=pacer,
            cost=1,
            label="chat",
        )
    except HttpError:
        # Permanently inaccessible context is optional. Let GoogleReadIncomplete propagate:
        # storing this reply first would make the root look like an already-known thread.
        return

    msgs = resp.get("messages", [])
    if not msgs:
        return
    root = msgs[0]
    payload = _format_message_payload(root, space_lbl, channel_role, overrides, unknown_ids)
    create_time = root.get("createTime") or utc_now_iso()
    mod_hash = hashlib.sha256(
        f"{root.get('lastUpdateTime') or create_time}|{payload['text']}".encode("utf-8")
    ).hexdigest()[:16]
    db.insert_context_only_raw_item(
        source_key=f"chat:{root['name']}",
        source_type="chat",
        thread_id=thread_id,
        container=space_lbl,
        item_timestamp=create_time,
        modified_token=mod_hash,
        payload=payload,
    )
    if payload.get("edited_at"):
        legacy = hashlib.sha256(f"{create_time}|{payload['text']}".encode("utf-8")).hexdigest()[:16]
        _remember_observed_edit(db, f"chat:{root['name']}", payload["edited_at"], (mod_hash, legacy))


def list_live_spaces(service: Any) -> list[dict[str, Any]]:
    pacer = QuotaPacer(600, min_interval_sec=0.05, label="chat")
    spaces: list[dict[str, Any]] = []
    page_token: str | None = None
    space_filter = (
        'spaceType = "SPACE" OR spaceType = "GROUP_CHAT" OR spaceType = "DIRECT_MESSAGE"'
    )
    while True:
        resp = execute_with_retry(
            lambda pt=page_token: service.spaces()
            .list(filter=space_filter, pageSize=1000, pageToken=pt)
            .execute(),
            pacer=pacer,
            cost=1,
            label="chat",
        )
        spaces.extend(resp.get("spaces", []))
        page_token = resp.get("nextPageToken")
        if not page_token:
            break
    return spaces


def sync_chat(
    service: Any,
    db: WorkspaceDB,
    config: dict[str, Any],
    *,
    since_dt: datetime | None = None,
    until_dt: datetime | None = None,
    update_watermark: bool = True,
) -> dict[str, int]:
    """
    Syncs DMs, Group Chats, and ONLY allowlisted Spaces (tagged with their role:
    work | general | announcement | info | learning).
    """
    chat_cfg = config.get("chat", {})
    if not chat_cfg.get("enabled", True):
        return {
            "inserted": 0, "updated": 0, "unchanged": 0,
            "spaces_checked": 0, "spaces_not_in_allowlist": 0,
        }

    now = datetime.now(timezone.utc)
    since_dt = chat_since(db, since_dt, now)

    channels_cfg = chat_cfg.get("channels") or {}
    if not any(channels_cfg.get(r) for r in CHANNEL_ROLE_ORDER) and not chat_cfg.get("project_spaces"):
        print(
            "       [chat] Note: chat.channels allowlist is empty, only DMs & Group Chats "
            "will be scanned. Run `python app.py list-spaces` to add Spaces to config.yaml."
        )

    user_overrides: dict[str, str] = dict(chat_cfg.get("user_name_overrides", {}))
    unknown_user_ids: set[str] = set()
    pacer = QuotaPacer(600, min_interval_sec=0.05, label="chat")
    spaces = list_live_spaces(service)

    stats: dict[str, Any] = {
        "inserted": 0,
        "updated": 0,
        "unchanged": 0,
        "spaces_checked": 0,
        "spaces_not_in_allowlist": 0,
    }
    filter_parts = [f'createTime > "{_to_rfc3339_z(since_dt)}"']
    if until_dt is not None:
        filter_parts.append(f'createTime < "{_to_rfc3339_z(until_dt)}"')
    msg_filter = " AND ".join(filter_parts)

    checked_root_threads: set[str] = set()
    inaccessible_spaces: list[str] = []
    read_failed = False
    seen_users: dict[str, str] = {}

    for space in spaces:
        # Google Meet continuous meeting chats are unthreaded SPACEs; skip them so
        # substring allowlist rules never accidentally pull ephemeral meeting chats.
        if space.get("spaceType") == "SPACE" and space.get("spaceThreadingState") == "UNTHREADED_MESSAGES":
            stats["spaces_not_in_allowlist"] += 1
            continue
        role = resolve_chat_role(
            chat_cfg,
            space_type=space.get("spaceType"),
            display_name=space.get("displayName") or "",
            space_id=space.get("name") or "",
        )
        if role is None:
            stats["spaces_not_in_allowlist"] += 1
            continue
        bound_project = resolve_chat_project(
            chat_cfg,
            display_name=space.get("displayName") or "",
            space_id=space.get("name") or "",
        )

        last_active = _parse_iso(space.get("lastActiveTime"))
        if last_active and last_active < since_dt:
            continue

        space_name = space["name"]
        space_lbl = _space_label(space)
        stats["spaces_checked"] += 1

        msg_token: str | None = None
        while True:
            try:
                resp = execute_with_retry(
                    lambda sn=space_name, pt=msg_token: service.spaces()
                    .messages()
                    .list(parent=sn, filter=msg_filter, pageSize=1000, pageToken=pt)
                    .execute(),
                    pacer=pacer,
                    cost=1,
                    label="chat",
                )
            except (HttpError, GoogleReadIncomplete) as exc:
                if isinstance(exc, HttpError) and (status := exc.status_code) in (403, 404):
                    inaccessible_spaces.append(f"{space_lbl} (HTTP {status})")
                else:
                    read_failed = True
                    print(f"       [chat] ERROR reading {space_lbl}: {exc}")
                break

            for msg in resp.get("messages", []):
                create_time = msg.get("createTime") or utc_now_iso()
                update_time = msg.get("lastUpdateTime") or create_time
                thread_id = (msg.get("thread") or {}).get("name")
                sender = msg.get("sender") or {}
                if sender.get("name") and sender.get("displayName"):
                    seen_users[sender["name"]] = sender["displayName"]
                for note in msg.get("annotations") or []:
                    user = (note.get("userMention") or {}).get("user") or {}
                    if user.get("name") and user.get("displayName"):
                        seen_users.setdefault(user["name"], user["displayName"])
                payload = _format_message_payload(
                    msg, space_lbl, role, user_overrides, unknown_user_ids, project=bound_project
                )
                if not payload["text"] and not payload.get("attachments"):
                    continue

                if (
                    thread_id
                    and msg.get("threadReply")
                    and thread_id not in checked_root_threads
                ):
                    checked_root_threads.add(thread_id)
                    if not db.has_thread("chat", thread_id):
                        _fetch_and_store_thread_root(
                            service, pacer, db, space_name, space_lbl, role,
                            thread_id, user_overrides, unknown_user_ids,
                        )

                mod_hash = hashlib.sha256(
                    f"{update_time}|{role}|{payload['text']}".encode("utf-8")
                ).hexdigest()[:16]
                res = db.upsert_raw_item(
                    source_key=f"chat:{msg['name']}",
                    source_type="chat",
                    thread_id=thread_id,
                    container=space_lbl,
                    item_timestamp=create_time,
                    modified_token=mod_hash,
                    payload=payload,
                )
                if res == "unchanged" and payload.get("edited_at"):
                    _remember_observed_edit(db, f"chat:{msg['name']}", payload["edited_at"], (mod_hash,))
                stats[res] += 1

            msg_token = resp.get("nextPageToken")
            if not msg_token:
                break

    # Advancing past a failed read would lose its messages for good.
    if update_watermark and until_dt is None and not read_failed:
        db.set_sync_value("last_sync_chat", now.replace(microsecond=0).isoformat())

    stats["complete"] = not read_failed
    save_chat_users(db, config, seen_users)

    if inaccessible_spaces:
        print(
            f"       [chat] Info: Skipped {len(inaccessible_spaces)} restricted space(s): "
            f"{inaccessible_spaces[:5]}"
        )
    if unknown_user_ids:
        print(
            f"       [chat] Tip: {len(unknown_user_ids)} sender ID(s) had no display name "
            f"(map key people in config.yaml -> chat.user_name_overrides), e.g.: "
            f"{sorted(unknown_user_ids)[:5]}"
        )

    return stats
