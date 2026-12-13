import { TextInput } from "@mantine/core";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { Section } from "./Section";
import { integerInput } from "./settingsIntegers";
import type { FormProps } from "./types/form";

export function BriefSettings({ form }: FormProps) {
  return (
    <>
      <Section title="Brief">
        <TextInput
          description="How long completed tasks stay visible to the AI"
          {...integerInput(form, "storage.completed_history_days")}
        />
      </Section>
      <Section title="Ranking" description="Tier sizes and day thresholds.">
        <FieldGroup>
          <TextInput {...integerInput(form, "ranking.now_max")} />
          <TextInput {...integerInput(form, "ranking.today_max")} />
        </FieldGroup>
        <FieldGroup>
          <TextInput {...integerInput(form, "ranking.due_soon_days")} />
          <TextInput {...integerInput(form, "ranking.week_days")} />
        </FieldGroup>
        <FieldGroup>
          <TextInput {...integerInput(form, "ranking.overdue_stale_days")} />
          <TextInput {...integerInput(form, "ranking.quiet_days")} />
        </FieldGroup>
        <FieldGroup>
          <TextInput {...integerInput(form, "ranking.rsvp_days")} />
          <TextInput {...integerInput(form, "ranking.fyi_days")} />
          <TextInput {...integerInput(form, "ranking.group_reviews_from")} />
        </FieldGroup>
      </Section>
    </>
  );
}
