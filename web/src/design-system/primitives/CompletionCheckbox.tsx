import { Checkbox, type CheckboxProps } from "@mantine/core";

const standalone = { body: "tw:w-target tw:justify-center", label: "tw:p-0" };

export function CompletionCheckbox({ label, ...props }: CheckboxProps) {
  return <Checkbox {...props} radius="xl" label={label ?? <span aria-hidden />} classNames={label ? {} : standalone} />;
}
