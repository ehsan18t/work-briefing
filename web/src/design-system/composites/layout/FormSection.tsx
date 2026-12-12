import { Fieldset, Stack, Text } from "@mantine/core";
import { type ReactNode, useId } from "react";

export function FormSection({ legend, hint, children }: { legend: string; hint: string; children: ReactNode }) {
  const hintId = useId();
  return (
    <Fieldset variant="unstyled" legend={legend} aria-describedby={hintId} miw={0}>
      <Stack gap="sm">
        <Text size="sm" c="dimmed" id={hintId}>
          {hint}
        </Text>
        {children}
      </Stack>
    </Fieldset>
  );
}
