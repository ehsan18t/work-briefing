import { randomId } from "@mantine/hooks";
import type { Settings } from "../../../../shared/types";
import type { SettingsDraft } from "./types/form";

export const MAX_DEFAULT_SAVINGS = 1_000_000_000;

export function defaultSavingsError(minor = 0) {
  if (minor > MAX_DEFAULT_SAVINGS * 100) {
    return `Default monthly savings target must be ${MAX_DEFAULT_SAVINGS.toLocaleString("en-US")} or less.`;
  }
}

function overridesText(map: Record<string, string>): string {
  return Object.entries(map)
    .map(([k, v]) => `${k} = ${v}`)
    .join("\n");
}

function parseOverrides(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function modelText(settings: Settings): string {
  return JSON.stringify({ profiles: settings.llm.profiles, models: settings.llm.models }, null, 2);
}

export function createDraft(settings: Settings): SettingsDraft {
  return {
    ...settings,
    projects: settings.projects.map((project) => ({ ...project, rowId: randomId() })),
    github: { ...settings.github, repos: settings.github.repos.map((repo) => ({ ...repo, rowId: randomId() })) },
    models: modelText(settings),
    overrides: overridesText(settings.chat.user_name_overrides),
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

export function serializeDraft({ models, overrides, projects, github, ...values }: SettingsDraft): Settings {
  const llm = parseModels(models);
  if (!llm) throw new Error("Enter valid JSON with profiles and models objects under Model.");
  const savingsError = defaultSavingsError(values.money?.default_monthly_savings_minor);
  if (savingsError) throw new Error(`Notifications: ${savingsError}`);
  return {
    ...values,
    projects: projects.map(({ rowId, ...project }) => project),
    github: { ...github, repos: github.repos.map(({ rowId, ...repo }) => repo) },
    llm: { ...values.llm, ...llm },
    chat: { ...values.chat, user_name_overrides: parseOverrides(overrides) },
  };
}
