import { Group, Input } from "@mantine/core";
import { type ReactNode, useId } from "react";
import { HelpHint } from "../../primitives/HelpHint";

export function HelpField({
  label,
  help,
  children,
}: {
  label: string;
  help: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div>
      <Group gap={0} wrap="nowrap" align="flex-end">
        <Input.Label htmlFor={id}>{label}</Input.Label>
        <HelpHint label={label} text={help} />
      </Group>
      {children(id)}
    </div>
  );
}
