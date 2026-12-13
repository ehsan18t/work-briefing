import { TagsInput, TextInput } from "@mantine/core";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { HelpField } from "../../design-system/composites/layout/HelpField";
import { SearchSelect } from "../../design-system/primitives/SearchSelect";
import { timezoneError } from "./draft";
import { Section } from "./Section";
import { integerInput } from "./settingsIntegers";
import type { FormProps } from "./types/form";

const TIMEZONES = Intl.supportedValuesOf?.("timeZone") ?? [];

export function Profile({ form }: FormProps) {
  // Keep the selection first for keyboard reselection. Intl may omit UTC or a saved alias.
  const timezone = form.values.user.timezone;
  const zones = new Set(
    [timezone, form.getInitialValues().user.timezone, "UTC", ...TIMEZONES].filter((zone) => zone?.trim()),
  );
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
        <SearchSelect
          label="Timezone"
          required
          allowDeselect={false}
          data={[...zones]}
          {...form.getInputProps("user.timezone")}
          error={timezoneError(timezone)}
        />
        <HelpField label="Morning refresh hour" help="Local hour for the daily refresh">
          {(id) => <TextInput id={id} {...integerInput(form, "user.morning_hour")} />}
        </HelpField>
      </FieldGroup>
    </Section>
  );
}
