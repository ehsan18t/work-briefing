import { useForm } from "@mantine/form";
import { useRef, useState } from "react";
import type { PreviewState } from "../../types/PreviewState";
import { longProject, projectError } from "../constants/projects";

export function useReferenceForm(state: PreviewState) {
  const statusRef = useRef<HTMLSpanElement>(null);
  const [saved, setSaved] = useState(state === "success");
  const empty = state === "empty";
  const long = state === "long";
  const form = useForm({
    name: "ledger-reference",
    initialValues: {
      title: empty
        ? ""
        : long
          ? "Review the launch brief and confirm accessibility changes with regional project leads"
          : "Review the launch brief",
      project: empty || state === "error" ? null : long ? longProject : "Signal",
      done: false,
      day: "Today",
      reminder: !empty,
      code: empty ? "" : "demo-only",
    },
    initialErrors: state === "error" ? { project: projectError } : {},
    validate: {
      title: (value) => (value.trim() ? null : "Enter a task title."),
      project: (value) => (value ? null : projectError),
    },
    onValuesChange: () => setSaved(false),
  });
  const pending = form.submitting || state === "loading";
  const disabled = pending || state === "disabled";
  const readOnly = state === "readonly";
  function clearTitle() {
    form.setFieldValue("title", "");
    form.getInputNode("title")?.focus();
  }
  const submit = form.onSubmit(
    async () => {
      if (disabled || readOnly) return;
      statusRef.current?.focus();
      await new Promise((resolve) => window.setTimeout(resolve, 900));
      setSaved(true);
    },
    (errors) => form.getInputNode(errors.title ? "title" : "project")?.focus(),
  );
  let status = "Local preview only.";
  if (readOnly) status = "Read-only preview.";
  if (saved) status = "Saved in this preview.";
  if (pending) status = "Saving sample…";
  return { form, pending, saved, status, statusRef, disabled, readOnly, clearTitle, submit };
}
