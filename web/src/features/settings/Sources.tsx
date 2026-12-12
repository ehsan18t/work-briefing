import { Group, MultiSelect, NumberInput, Switch, TagsInput, Textarea, TextInput } from "@mantine/core";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { GitHubSettings } from "./GitHubSettings";
import { values } from "./options";
import { PickerButton } from "./PickerButton";
import { Section } from "./Section";
import type { GoogleOptions, SourceProps } from "./types/form";

const ROLE_HELP: Record<string, string> = {
  work: "Your team's spaces: asks and promises become tasks",
  general: "Tasks only when you or your projects are named",
  announcement: "Decisions and changes; tasks only when you or your projects are named",
  info: "Knowledge to keep up with, such as status, advisories and release notes. Never a task unless you are named.",
  learning: "Articles, videos and tools shared for work",
};

export function Sources({
  form,
  opts,
  spaces,
  folders,
  calendars,
}: SourceProps & { folders: GoogleOptions; calendars: GoogleOptions }) {
  const v = form.values;

  return (
    <>
      <Section
        title="First refresh"
        description="How far back the first refresh reads. Use Backfill under Connections to read back again later."
      >
        <NumberInput
          label="Read back (days)"
          description="0 reads only what is new. Up to 90."
          min={0}
          max={90}
          {...form.getInputProps("collector.initial_backfill_days")}
        />
      </Section>
      <Section title="Gmail">
        <Switch label="Read Gmail" {...form.getInputProps("gmail.enabled", { type: "checkbox" })} />
        <TextInput
          label="Exclude query"
          description="Gmail search syntax"
          {...form.getInputProps("gmail.exclude_query")}
        />
        <TagsInput label="Ignored senders" {...form.getInputProps("gmail.ignored_senders")} />
        <FieldGroup>
          <NumberInput label="Max body characters" {...form.getInputProps("gmail.max_body_chars")} />
          <NumberInput label="Quota units per minute" {...form.getInputProps("gmail.max_units_per_minute")} />
        </FieldGroup>
      </Section>
      <Section title="Calendar">
        <Switch label="Read Calendar" {...form.getInputProps("calendar.enabled", { type: "checkbox" })} />
        <PickerButton state={calendars} label="List my calendars" />
        <MultiSelect
          label="Calendars"
          data={values(v.calendar.calendar_ids, calendars.data?.options)}
          {...form.getInputProps("calendar.calendar_ids")}
        />
        <FieldGroup>
          <NumberInput label="Look back (days)" {...form.getInputProps("calendar.lookback_days")} />
          <NumberInput label="Look ahead (days)" {...form.getInputProps("calendar.lookahead_days")} />
        </FieldGroup>
      </Section>
      <Section
        title="Chat"
        description="Project-specific spaces and group chats live under the Projects tab. Configure shared/company spaces and direct messages here."
      >
        <Switch label="Read Google Chat" {...form.getInputProps("chat.enabled", { type: "checkbox" })} />
        <Switch label="Direct messages" {...form.getInputProps("chat.include_dms", { type: "checkbox" })} />
        <Switch
          label="Include all other group chats"
          description="Off (recommended): only group chats selected on a project or below are read. On: reads every group chat, including notification bots."
          {...form.getInputProps("chat.include_group_chats", { type: "checkbox" })}
        />
        <PickerButton state={spaces} label="Load spaces & group chats" />
        {(["work", "general", "announcement", "info", "learning"] as const).map((role) => (
          <MultiSelect
            key={role}
            label={
              role === "work"
                ? "Other work spaces (unassigned to a project)"
                : `${role[0]?.toUpperCase()}${role.slice(1)} spaces`
            }
            description={ROLE_HELP[role]}
            data={values(v.chat.channels[role], spaces.data?.options)}
            {...form.getInputProps(`chat.channels.${role}`)}
          />
        ))}
        <Textarea
          label="Name overrides"
          description="One per line: email or user ID = display name"
          autosize
          minRows={2}
          {...form.getInputProps("overrides")}
        />
        <NumberInput label="Thread context messages" {...form.getInputProps("chat.thread_context_messages")} />
      </Section>
      <Section title="Meeting notes" description="Google Docs transcripts and Gemini notes from Drive.">
        <Switch label="Read meeting notes" {...form.getInputProps("drive_transcripts.enabled", { type: "checkbox" })} />
        <Switch
          label="Docs attached to calendar events"
          {...form.getInputProps("drive_transcripts.include_calendar_attachments", { type: "checkbox" })}
        />
        <Group align="flex-end">
          <TextInput
            aria-label="Folder name contains"
            placeholder="Folder name contains…"
            value={folders.q}
            onChange={(e) => folders.setQ(e.currentTarget.value)}
            style={{ flex: 1 }}
          />
          <PickerButton state={folders} label="Search folders" />
        </Group>
        <MultiSelect
          label="Folders"
          data={values(v.drive_transcripts.folder_ids, folders.data?.options)}
          {...form.getInputProps("drive_transcripts.folder_ids")}
        />
        <TagsInput label="Title keywords" {...form.getInputProps("drive_transcripts.title_keywords")} />
        <TagsInput label="Exclude title keywords" {...form.getInputProps("drive_transcripts.exclude_title_keywords")} />
        <NumberInput label="Minimum characters" {...form.getInputProps("drive_transcripts.min_substantive_chars")} />
      </Section>
      <GitHubSettings form={form} opts={opts} />
      <Section
        title="Jira"
        description="Set each project's Jira Cloud site on the Projects tab. Tokens live in runner secrets: JIRA_SITE + JIRA_API_TOKEN for one site, or JIRA_SITES_JSON for multiple sites."
      >
        <Switch label="Read Jira" {...form.getInputProps("jira.enabled", { type: "checkbox" })} />
        <TextInput
          label="Site"
          placeholder="https://your-site.atlassian.net"
          {...form.getInputProps("jira.base_url")}
        />
        <TextInput label="Login email" description="Empty uses your work email" {...form.getInputProps("jira.email")} />
        <TagsInput
          label="Project keys"
          description="Empty uses your projects' shorthands"
          data={(opts.jira_project ?? []).map((o) => o.value)}
          {...form.getInputProps("jira.project_keys")}
        />
        <TagsInput
          label="Handed-off statuses"
          data={(opts.jira_status ?? []).map((o) => o.value)}
          {...form.getInputProps("jira.handed_off_statuses")}
        />
        <NumberInput label="Look back (days)" {...form.getInputProps("jira.lookback_days")} />
      </Section>
    </>
  );
}
