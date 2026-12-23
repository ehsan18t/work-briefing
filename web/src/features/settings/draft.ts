import { randomId } from "@mantine/hooks";
import type { Settings } from "../../../../shared/types";
import { validateIntegers } from "./settingsIntegers";
import type { SettingsDraft } from "./types/form";

export const MAX_DEFAULT_SAVINGS = 1_000_000_000;

export function defaultSavingsError(minor = 0) {
  if (minor > MAX_DEFAULT_SAVINGS * 100) {
    return `Default monthly savings target must be ${MAX_DEFAULT_SAVINGS.toLocaleString("en-US")} or less.`;
  }
}

export function timezoneError(timezone: string) {
  if (!timezone?.trim()) return "Choose a timezone.";
}

function overridesText(map: Record<string, string>): string {
  return Object.entries(map)
    .map(([k, v]) => `${k} = ${v}`)
    .join("\n");
}

function parseOverrides(text: string): Record<string, string> {
  const names = new Map<string, string>();
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    const separator = line.indexOf("=");
    const key = line.slice(0, separator).trim();
    const name = line.slice(separator + 1).trim();
    if (separator < 1 || !key || !name) {
      throw new Error(`Sources: use email or user ID = display name on line ${index + 1} of Name overrides.`);
    }
    if (names.has(key)) throw new Error(`Sources: duplicate key on line ${index + 1} of Name overrides.`);
    names.set(key, name);
  }
  return Object.fromEntries(names);
}

export function createDraft(settings: Settings): SettingsDraft & { unreadableOverrides?: boolean } {
  return {
    ...settings,
    projects: settings.projects.map((project) => ({ ...project, rowId: randomId() })),
    github: { ...settings.github, repos: settings.github.repos.map((repo) => ({ ...repo, rowId: randomId() })) },
    // Keep user keys like "toString" out of form cloning and dirty checks. Only the textarea is edited.
    chat: { ...settings.chat, user_name_overrides: {} },
    overrides: overridesText(settings.chat.user_name_overrides),
    unreadableOverrides: Object.entries(settings.chat.user_name_overrides).some(
      ([key, name]) => /[=\r\n]/.test(key) || /[\r\n]/.test(name),
    ),
  };
}

export function serializeDraft(draft: ReturnType<typeof createDraft>): Settings {
  validateIntegers(draft);
  const { overrides, unreadableOverrides, projects, github, ...values } = draft;
  const zoneError = timezoneError(values.user.timezone);
  if (zoneError) throw new Error(`Profile: ${zoneError}`);
  const savingsError = defaultSavingsError(values.money?.default_monthly_savings_minor);
  if (savingsError) throw new Error(`Notifications: ${savingsError}`);
  if (unreadableOverrides)
    throw new Error("Saved name overrides cannot be represented in this form. Your draft is unchanged.");
  return {
    ...values,
    projects: projects.map(({ rowId, ...project }) => project),
    github: { ...github, repos: github.repos.map(({ rowId, ...repo }) => repo) },
    chat: { ...values.chat, user_name_overrides: parseOverrides(overrides) },
  };
}
