import { randomId } from "@mantine/hooks";
import type { ProjectConfig } from "../../../../../shared/types";
import type { FormProps } from "../types/form";

const EMPTY_PROJECT: ProjectConfig = {
  name: "",
  shorthand: "",
  keywords: [],
  chat_spaces: [],
  github_repos: [],
  jira_site: "",
  jira_email: "",
  jira_project_keys: [],
  jira_handed_off_statuses: [],
};

export function useProjects({ form }: FormProps) {
  return {
    addProject: () => form.insertListItem("projects", { ...structuredClone(EMPTY_PROJECT), rowId: randomId() }),
    removeProject: (i: number) => form.removeListItem("projects", i),
  };
}
