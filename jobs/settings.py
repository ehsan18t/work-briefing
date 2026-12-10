"""Website settings: the shared schema, validation, and the `config` dictionary the engine reads.

The website validates with the same schema (worker/src/settings.ts). The job validates again
before building `config`, so a bad row in the database can never reach the connectors.
"""
from __future__ import annotations

import copy
import json
import re
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

SCHEMA_PATH = Path(__file__).resolve().parent.parent / "schema" / "settings.json"
SCHEMA: dict[str, Any] = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
DEFAULTS: dict[str, Any] = SCHEMA["defaults"]
RULES: dict[str, dict[str, Any]] = SCHEMA["rules"]

GOOGLE_SCOPES = {
    "gmail": ["https://www.googleapis.com/auth/gmail.readonly"],
    "calendar": ["https://www.googleapis.com/auth/calendar.readonly"],
    "chat": [
        "https://www.googleapis.com/auth/chat.spaces.readonly",
        "https://www.googleapis.com/auth/chat.messages.readonly",
    ],
    "drive_transcripts": [
        "https://www.googleapis.com/auth/drive.readonly",
        "https://www.googleapis.com/auth/documents.readonly",
    ],
}
THINKING = {"minimal", "low", "medium", "high"}
STEPS = ("transcript", "briefing")
_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_REPO = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_NAME = re.compile(r"\A[A-Za-z0-9_.-]{1,40}\Z")
_BANNED_KEYS = {"__proto__", "constructor", "prototype"}


class SettingsError(ValueError):
    pass


def _int(value: Any, rule: dict[str, Any], where: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise SettingsError(f"{where} must be a whole number.")
    if value < rule.get("min", value) or value > rule.get("max", value):
        raise SettingsError(f"{where} must be between {rule.get('min')} and {rule.get('max')}.")
    return value


def _str(value: Any, rule: dict[str, Any], where: str) -> str:
    if not isinstance(value, str):
        raise SettingsError(f"{where} must be text.")
    value = value.strip()
    if len(value) < rule.get("min", 0):
        msg = f"{where} is required." if not value else f"{where} must be at least {rule['min']} characters."
        raise SettingsError(msg)
    if len(value) > rule.get("max", 10_000):
        raise SettingsError(f"{where} is longer than {rule['max']} characters.")
    fmt = rule.get("format")
    if value and fmt == "email" and not _EMAIL.match(value):
        raise SettingsError(f"{where} is not an email address.")
    if value and fmt == "repo":
        parts = value.split("/")
        if len(parts) != 2 or not _REPO.match(value) or any(p in (".", "..") for p in parts):
            raise SettingsError(f"{where} must look like owner/repo.")
    if value and fmt == "https" and not re.match(r"^https://[^\s/]+(/[^\s]*)?$", value):
        raise SettingsError(f"{where} must be an https:// address.")
    if value and fmt == "hhmm" and not re.match(r"^([01]\d|2[0-3]):[0-5]\d$", value):
        raise SettingsError(f"{where} must be a 24-hour time as HH:MM (e.g. 09:00).")
    if fmt == "timezone":
        try:
            ZoneInfo(value)
        except (KeyError, ValueError, OSError) as exc:
            raise SettingsError(f"{where}: '{value}' is not a known IANA timezone.") from exc
    if where == "money.currency":
        upper = value.upper()
        if not re.match(r"^[A-Z]{3}$", upper):
            raise SettingsError(f"{where} must be a 3-letter currency code (e.g. BDT, USD).")
        return upper
    return value


def _strings(value: Any, rule: dict[str, Any], where: str) -> list[str]:
    if not isinstance(value, list):
        raise SettingsError(f"{where} must be a list.")
    if len(value) > rule.get("max", 1000):
        raise SettingsError(f"{where} has more than {rule['max']} entries.")
    item_rule: dict[str, Any] = {"max": rule.get("itemMax", 500)}
    if rule.get("format"):
        item_rule["format"] = rule["format"]
    out = [_str(v, item_rule, f"{where}[{i}]") for i, v in enumerate(value)]
    return [v for v in out if v]


def _integers(value: Any, rule: dict[str, Any], where: str) -> list[int]:
    if not isinstance(value, list):
        raise SettingsError(f"{where} must be a list.")
    if len(value) > rule.get("max", 50):
        raise SettingsError(f"{where} has more than {rule['max']} entries.")
    item_rule = {"min": rule.get("min", 0), "max": rule.get("itemMax", 1000)}
    nums = [_int(v, item_rule, f"{where}[{i}]") for i, v in enumerate(value)]
    return sorted(set(nums), reverse=True)


def _item_field(value: Any, rule: dict[str, Any], where: str) -> Any:
    kind = rule.get("type", "string")
    if kind == "strings":
        return _strings([] if value is None else value, rule, where)
    if kind == "boolean":
        if value is None:
            return False
        if not isinstance(value, bool):
            raise SettingsError(f"{where} must be true or false.")
        return value
    if kind == "integer":
        return _int(value, rule, where)
    return _str("" if value is None else value, rule, where)


def _string_map(value: Any, rule: dict[str, Any], where: str) -> dict[str, str]:
    if not isinstance(value, dict):
        raise SettingsError(f"{where} must be a mapping.")
    if len(value) > rule.get("max", 1000):
        raise SettingsError(f"{where} has more than {rule['max']} entries.")
    limit = {"max": rule.get("itemMax", 500)}
    return {_str(k, limit, where): _str(v, limit, f"{where}.{k}") for k, v in value.items()}


def _models(value: Any, where: str, *, drop_unknown: bool = False) -> dict[str, Any]:
    if not isinstance(value, dict) or not value:
        raise SettingsError(f"{where} must define at least one model.")
    if len(value) > 20:
        raise SettingsError(f"{where} has more than 20 models.")
    out: dict[str, Any] = {}
    for name, raw in value.items():
        at = f"{where}.{name}"
        if not isinstance(name, str) or not _NAME.match(name) or name in _BANNED_KEYS:
            raise SettingsError(f"{at}: model names use letters, digits, '-', '_' or '.'.")
        if not isinstance(raw, dict):
            raise SettingsError(f"{at} must be a mapping.")
        unknown = set(raw) - {"id", "thinking", "limits", "chunk"}
        if not drop_unknown and unknown:
            raise SettingsError(f"{at} has unknown field(s): {', '.join(sorted(unknown))}.")
        model_id = _str(raw.get("id", ""), {"min": 1, "max": 100}, f"{at}.id")
        thinking = {} if raw.get("thinking") is None else raw.get("thinking")
        if not isinstance(thinking, dict) or set(thinking) - set(STEPS):
            raise SettingsError(f"{at}.thinking may only set transcript and briefing.")
        for step, level in thinking.items():
            if not isinstance(level, str) or level not in THINKING:
                raise SettingsError(f"{at}.thinking.{step} must be one of {sorted(THINKING)}.")
        limits = {} if raw.get("limits") is None else raw.get("limits")
        chunk = {} if raw.get("chunk") is None else raw.get("chunk")
        if not isinstance(limits, dict) or not isinstance(chunk, dict):
            raise SettingsError(f"{at}.limits and {at}.chunk must be mappings.")
        big = {"min": 1, "max": 100_000_000}
        lim = {k: _int(limits.get(k), big, f"{at}.limits.{k}") for k in ("rpm", "tpm", "rpd")}
        chk = {k: _int(chunk.get(k), big, f"{at}.chunk.{k}") for k in ("input_tokens", "output_tokens")}
        if chk["input_tokens"] + chk["output_tokens"] > lim["tpm"] * 0.8:
            raise SettingsError(
                f"{at}.chunk: input_tokens + output_tokens must stay under 80% of limits.tpm."
            )
        out[name] = {"id": model_id, "thinking": dict(thinking), "limits": lim, "chunk": chk}
    return out


def _profiles(value: Any, models: dict[str, Any], where: str) -> dict[str, Any]:
    if not isinstance(value, dict) or not value:
        raise SettingsError(f"{where} must define at least one profile.")
    out: dict[str, Any] = {}
    for name, raw in value.items():
        at = f"{where}.{name}"
        if not isinstance(name, str) or not _NAME.match(name) or name in _BANNED_KEYS:
            raise SettingsError(f"{at}: profile names use letters, digits, '-', '_' or '.'.")
        if not isinstance(raw, dict) or set(raw) != set(STEPS):
            raise SettingsError(f"{at} must name a model for transcript and briefing.")
        for step in STEPS:
            if not isinstance(raw[step], str) or raw[step] not in models:
                raise SettingsError(f"{at}.{step}: model '{raw[step]}' is not defined.")
        out[name] = {step: raw[step] for step in STEPS}
    return out


def _walk(value: Any, defaults: Any, path: str, out_models: dict[str, Any], *, drop_unknown: bool = False) -> Any:
    rule = RULES.get(path)
    if rule is None:
        if not isinstance(defaults, dict) or not isinstance(value, dict):
            raise SettingsError(f"{path or 'settings'} must be a mapping.")
        unknown = set(value) - set(defaults)
        if not drop_unknown and unknown:
            raise SettingsError(f"Unknown setting(s): {', '.join(sorted(f'{path}.{k}'.lstrip('.') for k in unknown))}.")
        result: dict[str, Any] = {}
        # Models first, so profiles can be checked against them.
        for key in sorted(defaults, key=lambda k: k != "models"):
            child = f"{path}.{key}".lstrip(".")
            result[key] = _walk(
                value.get(key, copy.deepcopy(defaults[key])), defaults[key], child, out_models, drop_unknown=drop_unknown
            )
        return {k: result[k] for k in defaults}
    kind = rule["type"]
    if kind == "boolean":
        if not isinstance(value, bool):
            raise SettingsError(f"{path} must be true or false.")
        return value
    if kind == "integer":
        return _int(value, rule, path)
    if kind == "string":
        return _str(value, rule, path)
    if kind == "strings":
        return _strings(value, rule, path)
    if kind == "integers":
        return _integers(value, rule, path)
    if kind == "stringMap":
        return _string_map(value, rule, path)
    if kind == "list":
        if not isinstance(value, list):
            raise SettingsError(f"{path} must be a list.")
        if len(value) > rule["max"]:
            raise SettingsError(f"{path} has more than {rule['max']} entries.")
        items = []
        for i, item in enumerate(value):
            if not isinstance(item, dict) or (not drop_unknown and set(item) - set(rule["item"])):
                raise SettingsError(f"{path}[{i}] must only have: {', '.join(rule['item'])}.")
            items.append({
                k: _item_field(item.get(k), r, f"{path}[{i}].{k}") for k, r in rule["item"].items()
            })
        return items
    if kind == "models":
        out_models.update(_models(value, path, drop_unknown=drop_unknown))
        return out_models
    if kind == "profiles":
        return _profiles(value, out_models, path)
    raise SettingsError(f"{path}: unknown rule type {kind}.")


def validate(settings: Any, *, drop_unknown: bool = False) -> dict[str, Any]:
    """Fills defaults and rejects anything the schema does not allow."""
    clean = _walk({} if settings is None else settings, DEFAULTS, "", {}, drop_unknown=drop_unknown)
    if clean["llm"]["profile"] not in clean["llm"]["profiles"]:
        raise SettingsError(f"llm.profile: '{clean['llm']['profile']}' is not one of llm.profiles.")
    return clean


def enabled_google_scopes(settings: dict[str, Any]) -> list[str]:
    scopes: list[str] = []
    for section, names in GOOGLE_SCOPES.items():
        if settings[section]["enabled"]:
            scopes += names
    return scopes


def origin(url: str) -> str:
    """scheme://host of an https address, lower-cased; empty for anything else."""
    from urllib.parse import urlsplit

    parts = urlsplit(str(url or "").strip())
    return f"https://{parts.netloc.lower()}" if parts.scheme == "https" and parts.netloc else ""


def jira_tokens_by_origin(environ: dict[str, str] | None = None) -> dict[str, tuple[str, str]]:
    """Map of pinned Jira https://host -> (api_token, optional_email) from runner secrets.

    Reads JIRA_SITES_JSON ({"https://site.atlassian.net": "token"} or
    {"https://site.atlassian.net": {"token": "...", "email": "..."}}) and the
    legacy single-site JIRA_SITE + JIRA_API_TOKEN pair.
    """
    import os

    env = os.environ if environ is None else environ
    out: dict[str, tuple[str, str]] = {}
    raw_json = str(env.get("JIRA_SITES_JSON") or "").strip()
    if raw_json:
        try:
            parsed = json.loads(raw_json)
        except json.JSONDecodeError:
            parsed = {}
        if isinstance(parsed, dict):
            for site, entry in parsed.items():
                key = origin(str(site))
                if not key:
                    continue
                if isinstance(entry, str) and entry.strip():
                    out[key] = (entry.strip(), "")
                elif isinstance(entry, dict) and str(entry.get("token") or "").strip():
                    out[key] = (str(entry["token"]).strip(), str(entry.get("email") or "").strip())
    pinned = origin(str(env.get("JIRA_SITE") or ""))
    single_token = str(env.get("JIRA_API_TOKEN") or "").strip()
    if pinned and single_token:
        out.setdefault(pinned, (single_token, ""))
    return out


def build_config(settings: dict[str, Any], workdir: str | Path) -> dict[str, Any]:
    """The same dictionary app.load_config returns, built from validated settings."""
    s = validate(settings)
    work = Path(workdir)
    user = {k: v for k, v in s["user"].items() if k != "morning_hour"}
    models = {
        name: {"provider": "gemini", "api_key_env": "GEMINI_API_KEY", **spec}
        for name, spec in s["llm"]["models"].items()
    }

    # Merge project-bound GitHub repos with any legacy github.repos entries (project-bound wins).
    repos: list[dict[str, str]] = []
    seen_repos: set[str] = set()
    for p in s["projects"]:
        proj = p["shorthand"] or p["name"]
        for repo in p.get("github_repos") or []:
            low = repo.lower()
            if low not in seen_repos:
                seen_repos.add(low)
                repos.append({"repo": repo, "project": proj})
    for entry in s["github"].get("repos") or []:
        low = entry["repo"].lower()
        if low not in seen_repos:
            seen_repos.add(low)
            repos.append(dict(entry))

    # Project-bound Google Chat spaces & group chats (treated as work + tagged with project).
    project_spaces: dict[str, list[str]] = {}
    for p in s["projects"]:
        proj = p["shorthand"] or p["name"]
        spaces = list(p.get("chat_spaces") or [])
        if proj and spaces:
            project_spaces[proj] = spaces

    # Multi-site Jira targets: each project may bind its own Jira Cloud site, plus legacy jira.base_url.
    jira_targets: list[dict[str, Any]] = []
    covered_keys_by_origin: dict[str, set[str]] = {}
    default_handed_off = list(s["jira"].get("handed_off_statuses") or ["QA"])
    for p in s["projects"]:
        site = str(p.get("jira_site") or "").strip().rstrip("/")
        if not site:
            continue
        proj = p["shorthand"] or p["name"]
        keys = [k.upper() for k in (p.get("jira_project_keys") or []) if k]
        if not keys and p.get("shorthand"):
            keys = [p["shorthand"].upper()]
        jira_targets.append({
            "base_url": site,
            "email": str(p.get("jira_email") or s["jira"].get("email") or ""),
            "project_keys": keys,
            "handed_off_statuses": list(p.get("jira_handed_off_statuses") or default_handed_off),
            "project": proj,
            "token_env": "JIRA_API_TOKEN",
        })
        site_origin = origin(site)
        if site_origin:
            covered_keys_by_origin.setdefault(site_origin, set()).update(keys)

    legacy_base = str(s["jira"].get("base_url") or "").strip().rstrip("/")
    if legacy_base:
        legacy_origin = origin(legacy_base)
        covered = covered_keys_by_origin.get(legacy_origin, set())
        legacy_keys = [k.upper() for k in (s["jira"].get("project_keys") or []) if k]
        if not legacy_keys:
            legacy_keys = [
                p["shorthand"].upper()
                for p in s["projects"]
                if p.get("shorthand") and not p.get("jira_site")
            ]
        uncovered_keys = [k for k in legacy_keys if k not in covered]
        if legacy_origin not in covered_keys_by_origin or uncovered_keys:
            jira_targets.append({
                "base_url": legacy_base,
                "email": str(s["jira"].get("email") or ""),
                "project_keys": uncovered_keys if legacy_origin in covered_keys_by_origin else legacy_keys,
                "handed_off_statuses": default_handed_off,
                "project": "",
                "token_env": "JIRA_API_TOKEN",
            })

    chat_cfg = {**s["chat"]}
    if project_spaces:
        chat_cfg["project_spaces"] = project_spaces

    return {
        "user": user,
        "projects": s["projects"],
        "storage": {
            "db_path": str(work / "workspace.db"),
            "backup_dir": str(work / "backups"),
            "export_dir": str(work / "exports"),
            "transcripts_dir": str(work / "transcripts"),
            "extracted_dir": str(work / "extracted"),
            "briefings_dir": str(work / "briefings"),
            "usage_file": str(work / "llm_usage.json"),
            "completed_history_days": s["storage"]["completed_history_days"],
        },
        "llm": {**s["llm"], "models": models},
        "ranking": s["ranking"],
        "auth": {"scopes": enabled_google_scopes(s)},
        "gmail": s["gmail"],
        "calendar": s["calendar"],
        "chat": chat_cfg,
        "drive_transcripts": s["drive_transcripts"],
        "github": {**s["github"], "repos": repos, "token_env": "GITHUB_TOKEN"},
        "jira": {**s["jira"], "targets": jira_targets, "token_env": "JIRA_API_TOKEN"},
    }


def import_config(config: dict[str, Any]) -> dict[str, Any]:
    """Settings from a local config.yaml. Machine paths, auth files and env names are dropped."""
    out: dict[str, Any] = {}
    for section, default in DEFAULTS.items():
        if section not in config:
            continue
        given = config[section]
        if isinstance(default, dict) and isinstance(given, dict):
            out[section] = {k: copy.deepcopy(v) for k, v in given.items() if k in default}
        else:
            out[section] = copy.deepcopy(given)
    if "llm" in out:
        out["llm"]["models"] = {
            name: {k: v for k, v in (spec or {}).items() if k in ("id", "thinking", "limits", "chunk")}
            for name, spec in (config["llm"].get("models") or {}).items()
        }
    if "github" in out:
        out["github"]["repos"] = [
            r if isinstance(r, dict) else {"repo": str(r), "project": ""}
            for r in out["github"].get("repos") or []
        ]
        out["github"]["repos"] = [{"repo": r.get("repo", ""), "project": r.get("project", "")} for r in out["github"]["repos"]]
    if "projects" in out:
        proj_keys = tuple(RULES["projects"]["item"].keys())
        out["projects"] = [
            {k: p[k] for k in proj_keys if k in p and p[k] is not None}
            for p in out["projects"] or []
            if isinstance(p, dict)
        ]
    if "chat" in out and out["chat"].get("user_name_overrides") is None:
        out["chat"]["user_name_overrides"] = {}
    for key in ("aliases",):
        if "user" in out and out["user"].get(key) is None:
            out["user"][key] = []
    return validate(out)
