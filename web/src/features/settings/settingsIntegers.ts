import type { ChangeEvent } from "react";
import schema from "../../../../schema/settings.json";
import type { Settings } from "../../../../shared/types";
import type { FormProps } from "./types/form";

const fields = [
  ["user.morning_hour", "Profile", "Morning refresh hour"],
  ["storage.completed_history_days", "Brief", "Closed-task history (days)"],
  ["ranking.now_max", "Brief", "Now: most shown"],
  ["ranking.today_max", "Brief", "Today: most shown"],
  ["ranking.due_soon_days", "Brief", "Due soon (days)"],
  ["ranking.week_days", "Brief", "This week (days)"],
  ["ranking.overdue_stale_days", "Brief", "Overdue becomes stale (days)"],
  ["ranking.quiet_days", "Brief", "Quiet becomes stale (days)"],
  ["ranking.rsvp_days", "Brief", "RSVP soon (days)"],
  ["ranking.fyi_days", "Brief", "FYI kept (days)"],
  ["ranking.group_reviews_from", "Brief", "Group reviews from"],
  ["collector.initial_backfill_days", "Sources", "Read back (days)"],
  ["gmail.max_body_chars", "Sources", "Max body characters"],
  ["gmail.max_units_per_minute", "Sources", "Quota units per minute"],
  ["calendar.lookback_days", "Sources: Calendar", "Look back (days)"],
  ["calendar.lookahead_days", "Sources", "Look ahead (days)"],
  ["chat.thread_context_messages", "Sources", "Thread context messages"],
  ["drive_transcripts.min_substantive_chars", "Sources", "Minimum characters"],
  ["jira.lookback_days", "Sources: Jira", "Look back (days)"],
  ["github.lookback_days", "Sources: GitHub", "Look back (days)"],
  ["llm.max_validation_retries", "Model", "Retries for invalid replies"],
  ["money.early_salary_day", "Notifications", "Early salary cutoff day"],
] as const;

function integerError(path: (typeof fields)[number][0], value: unknown) {
  const { min, max } = schema.rules[path];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return `Enter a whole number from ${min} to ${max}.`;
  }
}

// NumberInput can turn pasted fractions like "1/2" into 12. Keep invalid text intact until corrected.
export function integerInput(form: FormProps["form"], path: (typeof fields)[number][0]) {
  const input = form.getInputProps(path);
  return {
    ...input,
    label: path === "user.morning_hour" ? undefined : fields.find(([key]) => key === path)?.[2],
    inputMode: "numeric" as const,
    required: true,
    value: input.value ?? "",
    error: integerError(path, input.value),
    onChange(event: ChangeEvent<HTMLInputElement>) {
      const raw = event.currentTarget.value;
      const value = Number(raw);
      input.onChange(/^\d+$/.test(raw) && !integerError(path, value) ? value : raw);
    },
  };
}

export function validateIntegers(settings: Settings) {
  const sections: Record<string, object> = settings;
  for (const [path, section, label] of fields) {
    const dot = path.indexOf(".");
    const group = sections[path.slice(0, dot)];
    const error = integerError(path, group && Reflect.get(group, path.slice(dot + 1)));
    if (error) throw new Error(`${section}: ${label}. ${error}`);
  }
}
