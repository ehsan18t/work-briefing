from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone, tzinfo
from zoneinfo import ZoneInfo

# None means the system timezone.
_zone: tzinfo | None = None


def set_timezone(name: str) -> None:
    global _zone
    if not name:
        return
    try:
        _zone = ZoneInfo(name)
    except (KeyError, ValueError, OSError):
        # Windows has no IANA database: zoneinfo needs the tzdata package.
        print(
            f"[config] Timezone '{name}' could not be loaded, using the system timezone. "
            "Run `pip install -r requirements.txt`, then check user.timezone."
        )


def parse_iso(value: str) -> datetime:
    if value.endswith("z"):
        value = value[:-1] + "+00:00"
    dt = datetime.fromisoformat(value)
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def to_local(value: str) -> datetime:
    return parse_iso(value).astimezone(_zone)


def local_day(value: str) -> str:
    # A date without a time has no zone to convert from.
    return value if len(value) == 10 else to_local(value).strftime("%Y-%m-%d")


def local_minute(value: str) -> str:
    return to_local(value).strftime("%Y-%m-%d %H:%M")


def local_weekday_minute(value: str) -> str:
    return to_local(value).strftime("%a %Y-%m-%d %H:%M")


def local_stamp(value: str) -> str:
    return to_local(value).isoformat(timespec="seconds")


def today() -> str:
    return datetime.now(timezone.utc).astimezone(_zone).strftime("%Y-%m-%d")


def utc_stamp(value: str) -> str:
    return parse_iso(value).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def day_start_utc(day: str, *, plus_days: int = 0) -> str:
    d = date.fromisoformat(day) + timedelta(days=plus_days)
    naive = datetime.combine(d, time.min)
    local = naive.replace(tzinfo=_zone) if _zone else naive.astimezone()
    return local.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
