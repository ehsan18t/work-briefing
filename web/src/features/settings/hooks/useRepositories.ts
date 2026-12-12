import { randomId } from "@mantine/hooks";
import type { FormProps } from "../types/form";

export function useRepositories({ form }: FormProps) {
  const projectKeys = [...new Set(form.values.projects.map((p) => p.shorthand || p.name).filter(Boolean))];
  return {
    projectKeys,
    addRepo: () => form.insertListItem("github.repos", { rowId: randomId(), repo: "", project: "" }),
    removeRepo: (i: number) => form.removeListItem("github.repos", i),
    assign: (i: number, p: string | null) => form.setFieldValue(`github.repos.${i}.project`, p ?? ""),
  };
}
