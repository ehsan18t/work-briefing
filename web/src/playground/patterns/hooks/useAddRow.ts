import { useForm } from "@mantine/form";
import type { Draft } from "../types/Dataset";

export function useAddRow(onAdd: (row: Draft) => void) {
  const form = useForm({
    name: "add-row",
    initialValues: { title: "", category: "", quantity: 1 },
    validate: {
      title: (value) => (value.trim() ? null : "Enter a name."),
      category: (value) => (value ? null : "Choose an option."),
      quantity: (value) => (Number.isSafeInteger(value) && value > 0 ? null : "Enter a positive whole number."),
    },
  });
  const submit = form.onSubmit(
    ({ title, category, quantity }) => onAdd({ title: title.trim(), category, quantity }),
    (errors) => {
      const [field] = Object.keys(errors);
      if (field) form.getInputNode(field)?.focus();
    },
  );
  return { form, submit };
}
