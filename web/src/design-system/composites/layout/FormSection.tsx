import { Fieldset, Stack, Text } from "@mantine/core";
import { type ReactNode, useId } from "react";

export function FormSection({ legend, hint, children }: { legend: string; hint: string; children: ReactNode }) {
  const hintId = useId();
  return (
    <Fieldset
      variant="unstyled"
      legend={legend}
      classNames={{ legend: "tw:p-0 tw:text-caption tw:font-bold tw:uppercase tw:tracking-widest tw:text-accent" }}
      aria-describedby={hintId}
      className="tw:min-w-0"
    >
      <Stack gap="md">
        <Text size="sm" c="dimmed" id={hintId}>
          {hint}
        </Text>
        {children}
      </Stack>
    </Fieldset>
  );
}
