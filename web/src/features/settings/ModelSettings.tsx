import { Alert, Button, Group, JsonInput, NumberInput, Select, Text } from "@mantine/core";
import type { Settings } from "../../../../shared/types";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { modelProfileError } from "./draft";
import { useModelSettings } from "./hooks/useModelSettings";
import { Section } from "./Section";
import type { FormProps } from "./types/form";

export function ModelSettings({ form, defaults }: FormProps & { defaults: Settings }) {
  const { profiles, missingDefaultModels, missingDefaultProfiles, addDefaultLlm } = useModelSettings(
    { form },
    defaults,
  );
  const error = modelProfileError(form.values.llm.profile, profiles);
  return (
    <Section title="Model" description="Gemini only. The key is GEMINI_API_KEY in your runner repository's secrets.">
      <FieldGroup>
        <Select
          label="Profile"
          required
          allowDeselect={false}
          data={profiles}
          {...form.getInputProps("llm.profile")}
          value={error ? null : form.values.llm.profile}
          error={error}
        />
        <NumberInput
          label="Retries for invalid replies"
          min={0}
          max={5}
          {...form.getInputProps("llm.max_validation_retries")}
        />
      </FieldGroup>
      {(missingDefaultModels.length > 0 || missingDefaultProfiles.length > 0) && (
        <Alert color="accent" variant="light" title="New built-in model defaults available">
          <Group justify="space-between" align="center" gap="sm" wrap="wrap">
            <Text size="sm">
              Missing from your saved config:{" "}
              {[
                missingDefaultProfiles.length ? `profiles (${missingDefaultProfiles.join(", ")})` : "",
                missingDefaultModels.length ? `models (${missingDefaultModels.join(", ")})` : "",
              ]
                .filter(Boolean)
                .join(" and ")}
              .
            </Text>
            <Button variant="light" onClick={addDefaultLlm}>
              Add defaults
            </Button>
          </Group>
        </Alert>
      )}
      <JsonInput
        label="Advanced: profiles and models"
        description="Limits exactly as AI Studio shows them. Input plus output tokens must stay under 80% of tpm."
        autosize
        minRows={10}
        maxRows={30}
        formatOnBlur
        {...form.getInputProps("models")}
      />
    </Section>
  );
}
