import { NumberInput } from "@mantine/core";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { Section } from "./Section";
import type { FormProps } from "./types/form";

export function BriefSettings({ form }: FormProps) {
  return (
    <>
      <Section title="Brief">
        <NumberInput
          label="Closed-task history (days)"
          description="How long completed tasks stay visible to the AI"
          {...form.getInputProps("storage.completed_history_days")}
        />
      </Section>
      <Section title="Ranking" description="Tier sizes and day thresholds.">
        <FieldGroup>
          <NumberInput label="Now: most shown" {...form.getInputProps("ranking.now_max")} />
          <NumberInput label="Today: most shown" {...form.getInputProps("ranking.today_max")} />
        </FieldGroup>
        <FieldGroup>
          <NumberInput label="Due soon (days)" {...form.getInputProps("ranking.due_soon_days")} />
          <NumberInput label="This week (days)" {...form.getInputProps("ranking.week_days")} />
        </FieldGroup>
        <FieldGroup>
          <NumberInput label="Overdue becomes stale (days)" {...form.getInputProps("ranking.overdue_stale_days")} />
          <NumberInput label="Quiet becomes stale (days)" {...form.getInputProps("ranking.quiet_days")} />
        </FieldGroup>
        <FieldGroup>
          <NumberInput label="RSVP soon (days)" {...form.getInputProps("ranking.rsvp_days")} />
          <NumberInput label="FYI kept (days)" {...form.getInputProps("ranking.fyi_days")} />
          <NumberInput label="Group reviews from" {...form.getInputProps("ranking.group_reviews_from")} />
        </FieldGroup>
      </Section>
    </>
  );
}
