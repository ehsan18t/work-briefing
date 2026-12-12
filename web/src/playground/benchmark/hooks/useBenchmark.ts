import { useForm } from "@mantine/form";
import { longProject } from "../../reference/constants/projects";
import type { PreviewState } from "../../types/PreviewState";
import { teams } from "../constants/teams";

export function useBenchmark(state: PreviewState) {
  const empty = state === "empty";
  const long = state === "long";
  return useForm({
    initialValues: {
      title:
        empty || state === "error"
          ? ""
          : long
            ? "Review the quarterly launch brief with the research team"
            : "Review launch brief",
      project: empty ? null : long ? longProject : "Signal",
      teams: empty ? [] : long ? teams : ["Design", "QA"],
      review: !empty,
      reminder: state === "success",
    },
    initialErrors: state === "error" ? { title: "Enter a task title." } : {},
    validate: { title: (value) => (value.trim() ? null : "Enter a task title.") },
    validateInputOnBlur: ["title"],
  });
}
