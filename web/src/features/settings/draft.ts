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

export function modelProfileError(profile: string, profiles: string[]) {
  if (!profile?.trim() || !profiles.includes(profile)) return "Choose a profile listed in the model JSON.";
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

function modelText(settings: Settings): string {
  return JSON.stringify({ profiles: settings.llm.profiles, models: settings.llm.models }, null, 2);
}

export function createDraft(settings: Settings): SettingsDraft & { unreadableOverrides?: boolean } {
  return {
    ...settings,
    projects: settings.projects.map((project) => ({ ...project, rowId: randomId() })),
    github: { ...settings.github, repos: settings.github.repos.map((repo) => ({ ...repo, rowId: randomId() })) },
    models: modelText(settings),
    // Keep user keys like "toString" out of form cloning and dirty checks. Only the textarea is edited.
    chat: { ...settings.chat, user_name_overrides: {} },
    overrides: overridesText(settings.chat.user_name_overrides),
    unreadableOverrides: Object.entries(settings.chat.user_name_overrides).some(
      ([key, name]) => /[=\r\n]/.test(key) || /[\r\n]/.test(name),
    ),
  };
}

// The Worker validates individual profile and model entries, including custom ones.
export function parseModels(text: string) {
  try {
    const parsed: Pick<Settings["llm"], "profiles" | "models"> = JSON.parse(text);
    if (
      parsed?.profiles &&
      typeof parsed.profiles === "object" &&
      !Array.isArray(parsed.profiles) &&
      parsed.models &&
      typeof parsed.models === "object" &&
      !Array.isArray(parsed.models)
    )
      return { profiles: parsed.profiles, models: parsed.models };
  } catch {
    return null;
  }
  return null;
}

export function serializeDraft(draft: ReturnType<typeof createDraft>): Settings {
  validateIntegers(draft);
  const { models, overrides, unreadableOverrides, projects, github, ...values } = draft;
  const llm = parseModels(models);
  if (!llm) throw new Error("Enter valid JSON with profiles and models objects under Model.");
  const zoneError = timezoneError(values.user.timezone);
  if (zoneError) throw new Error(`Profile: ${zoneError}`);
  const profileError = modelProfileError(values.llm.profile, Object.keys(llm.profiles));
  if (profileError) throw new Error(`Model: ${profileError}`);
  const savingsError = defaultSavingsError(values.money?.default_monthly_savings_minor);
  if (savingsError) throw new Error(`Notifications: ${savingsError}`);
  if (unreadableOverrides)
    throw new Error("Saved name overrides cannot be represented in this form. Your draft is unchanged.");
  return {
    ...values,
    projects: projects.map(({ rowId, ...project }) => project),
    github: { ...github, repos: github.repos.map(({ rowId, ...repo }) => repo) },
    llm: { ...values.llm, ...llm },
    chat: { ...values.chat, user_name_overrides: parseOverrides(overrides) },
  };
}
