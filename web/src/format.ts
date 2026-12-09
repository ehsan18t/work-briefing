// Display helpers for dates and run states.
import dayjs from "dayjs";

export function day(value: string | null | undefined): string {
  if (!value) return "";
  return dayjs(value.slice(0, 10)).format("ddd D MMM");
}

export function when(value: string | null | undefined): string {
  if (!value) return "";
  return dayjs(value).format("D MMM, HH:mm");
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
  queued: "gray",
  dispatched: "blue",
  running: "blue",
  succeeded: "green",
  partial: "yellow",
  failed: "red",
  needs_update: "orange",
  cancelled: "gray",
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
  ok: { label: "OK", color: "green" },
  off: { label: "Off", color: "gray" },
  failed: { label: "Failed", color: "red" },
  needs_reconnection: { label: "Reconnect", color: "orange" },
  needs_connection: { label: "Not connected", color: "orange" },
  not_configured: { label: "Not configured", color: "gray" },
  quota: { label: "Quota used", color: "yellow" },
  partial: { label: "Partly done", color: "yellow" },
  blocked: { label: "Blocked", color: "red" },
};

/** True when a YYYY-MM-DD date is within two weeks, or past. */
export function soon(date: string): boolean {
  return Date.parse(`${date}T00:00:00Z`) - Date.now() < 14 * 86_400_000;
}
