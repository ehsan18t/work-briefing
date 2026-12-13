import { randomId } from "@mantine/hooks";
import type { FormProps } from "../types/form";

export function useRepositories({ form }: FormProps) {
  const projectKeys = new Set<string>();
  let hasLongProjectKey = false;
  for (const { shorthand, name } of form.values.projects) {
    const key = shorthand.trim() || name.trim();
    if (key.length > 20) hasLongProjectKey = true;
    else if (key) projectKeys.add(key);
  }

  return {
    projectKeys: [...projectKeys],
    hasLongProjectKey,
    addRepo: () => form.insertListItem("github.repos", { rowId: randomId(), repo: "", project: "" }),
    removeRepo: (i: number) => form.removeListItem("github.repos", i),
    assign: (i: number, key: string | null) => {
      if (key === null || projectKeys.has(key)) form.setFieldValue(`github.repos.${i}.project`, key ?? "");
    },
  };
}
