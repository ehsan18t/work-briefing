// Display helpers for dates and run states.
import dayjs from "dayjs";

const TZ_OFFSET = /(?:[zZ]|[+-]\d{2}:?\d{2})$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Converts a date or ISO timestamp to a YYYY-MM-DD calendar day in `tz` (matching Worker `dueDay`). */
export function localDayKey(value: string | null | undefined, tz?: string): string {
  if (!value) return "";
  if (value.length <= 10 || !TZ_OFFSET.test(value)) return value.slice(0, 10);
  if (tz) {
    try {
      const d = new Date(value);
      if (!Number.isNaN(d.getTime())) {
        return new Intl.DateTimeFormat("en-CA", {
          timeZone: tz,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(d);
      }
    } catch {
      // fall through
    }
  }
  return dayjs(value).format("YYYY-MM-DD");
}

export function day(value: string | null | undefined, tz?: string): string {
  if (!value) return "";
  return dayjs(localDayKey(value, tz)).format("ddd D MMM");
}

export function when(value: string | null | undefined, tz?: string): string {
  if (!value) return "";
  const trimmed = value.trim();
  if (DATE_ONLY.test(trimmed)) return day(trimmed, tz);
  if (tz) {
    try {
      const d = new Date(trimmed);
      if (!Number.isNaN(d.getTime())) {
        const parts = new Intl.DateTimeFormat("en-GB", {
          timeZone: tz,
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).formatToParts(d);
        const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
        const hh = get("hour") === "24" ? "00" : get("hour");
        return `${get("day")} ${get("month")}, ${hh}:${get("minute")}`;
      }
    } catch {
      // fall through
    }
  }
  return dayjs(trimmed).format("D MMM, HH:mm");
}

export function meetingTime(start: string, end: string, tz: string, allDay: boolean): string {
  if (allDay) return "All day";
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
    const s = fmt.format(new Date(start));
    if (end && end.length > 10) return `${s} - ${fmt.format(new Date(end))}`;
    return s;
  } catch {
    return dayjs(start).format("HH:mm");
  }
}

export const PRIORITY_META: Record<string, { label: string; color: string }> = {
  urgent: { label: "Urgent", color: "danger" },
  high: { label: "High", color: "warning" },
  medium: { label: "Medium", color: "accent" },
  low: { label: "Low", color: "neutral" },
};

export const REPEAT_LABEL: Record<string, string> = {
  daily: "Daily",
  weekdays: "Weekdays",
  weekly: "Weekly",
  monthly: "Monthly",
};

export const ORIGIN_LABEL: Record<string, string> = {
  chat_dm: "DM",
  chat_group: "Group chat",
  chat_channel: "Channel",
  announcement: "Announcement",
  meeting: "Meeting",
  email: "Email",
  calendar: "Calendar",
};

export const EVIDENCE_TYPE_LABEL: Record<string, string> = {
  ...ORIGIN_LABEL,
  chat: "Chat",
  gmail: "Email",
  transcript: "Meeting",
  drive: "Meeting notes",
  jira: "Jira",
  github: "GitHub",
};

export function evidenceOriginLabel(type: string): string {
  const key = type.trim().toLowerCase();
  if (!key) return "";
  return EVIDENCE_TYPE_LABEL[key] ?? type.replaceAll("_", " ");
}

export function newOpId(): string {
  return crypto.randomUUID();
}

export const RUN_LABEL: Record<string, string> = {
  queued: "Queued",
  dispatched: "Waiting for GitHub",
  running: "Running",
  succeeded: "Finished",
  partial: "Finished with problems",
  failed: "Failed",
  needs_update: "Update your fork",
  cancelled: "Cancelled",
};

export const RUN_COLOR: Record<string, string> = {
  queued: "neutral",
  dispatched: "accent",
  running: "accent",
  succeeded: "success",
  partial: "warning",
  failed: "danger",
  needs_update: "warning",
  cancelled: "neutral",
};

export const SOURCE_LABEL: Record<string, string> = {
  gmail: "Gmail",
  calendar: "Calendar",
  chat: "Chat",
  drive: "Meeting notes",
  github: "GitHub",
  jira: "Jira",
  ai: "AI extraction",
};

export const SOURCE_STATE: Record<string, { label: string; color: string }> = {
  ok: { label: "OK", color: "success" },
  off: { label: "Off", color: "neutral" },
  failed: { label: "Failed", color: "danger" },
  needs_reconnection: { label: "Reconnect", color: "warning" },
  needs_connection: { label: "Not connected", color: "warning" },
  not_configured: { label: "Not configured", color: "neutral" },
  quota: { label: "Quota used", color: "warning" },
  partial: { label: "Partly done", color: "warning" },
  blocked: { label: "Blocked", color: "danger" },
};

/** True when a YYYY-MM-DD date is within two weeks, or past. */
export function soon(date: string): boolean {
  return Date.parse(`${date}T00:00:00Z`) - Date.now() < 14 * 86_400_000;
}
