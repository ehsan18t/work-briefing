import { NumberInput, TagsInput, TextInput } from "@mantine/core";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { HelpField } from "../../design-system/composites/layout/HelpField";
import { SearchSelect } from "../../design-system/primitives/SearchSelect";
import { Section } from "./Section";
import type { FormProps } from "./types/form";

const TIMEZONES = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : ["UTC"];

export function Profile({ form }: FormProps) {
  return (
    <Section title="Profile" description="Used to tell requests to you apart from everyone else's.">
      <TextInput label="Name" {...form.getInputProps("user.name")} />
      <TagsInput
        label="Other names people use for you"
        description="Press Enter after each one"
        {...form.getInputProps("user.aliases")}
      />
      <HelpField label="Work email" help="Matches mail addressed to you; also the Jira login email by default">
        {(id) => <TextInput id={id} {...form.getInputProps("user.email")} />}
      </HelpField>
      <FieldGroup>
        <SearchSelect label="Timezone" data={TIMEZONES} {...form.getInputProps("user.timezone")} />
        <HelpField label="Morning refresh hour" help="Local hour for the daily refresh">
          {(id) => <NumberInput id={id} min={0} max={23} {...form.getInputProps("user.morning_hour")} />}
        </HelpField>
      </FieldGroup>
    </Section>
  );
}
