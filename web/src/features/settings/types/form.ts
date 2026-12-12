import type { UseFormReturnType } from "@mantine/form";
import type { Option, Settings } from "../../../../../shared/types";

import type { useGoogleOptions } from "../hooks/useGoogleOptions";

export type SettingsDraft = Omit<Settings, "projects" | "github"> & {
  models: string;
  overrides: string;
  projects: (Settings["projects"][number] & { rowId: string })[];
  github: Omit<Settings["github"], "repos"> & { repos: (Settings["github"]["repos"][number] & { rowId: string })[] };
};
export interface FormProps {
  form: UseFormReturnType<SettingsDraft>;
}
export type GoogleOptions = ReturnType<typeof useGoogleOptions>;
export interface SourceProps extends FormProps {
  opts: Record<string, Option[]>;
  spaces: GoogleOptions;
}

export interface SettingsFormProps {
  initial: Settings;
  defaults: Settings;
  version: number;
  needsSave: boolean;
  tab: string;
}
