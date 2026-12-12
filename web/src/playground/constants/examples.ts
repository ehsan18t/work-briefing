import { Benchmark } from "../benchmark/Benchmark";
import { Fields } from "../fields/Fields";
import { Interaction } from "../interaction/Interaction";
import { Patterns } from "../patterns/Patterns";
import { ReferenceForm } from "../reference/ReferenceForm";

export const examples = [
  { value: "form", label: "Form", title: "Reference form", view: ReferenceForm },
  { value: "fields", label: "Fields", title: "Fields", view: Fields },
  { value: "actions", label: "Actions", title: "Actions and feedback", view: Interaction },
  { value: "patterns", label: "Patterns", title: "Collections", view: Patterns },
  { value: "benchmark", label: "Task details", title: "Task details", view: Benchmark },
] as const;
