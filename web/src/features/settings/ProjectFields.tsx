import { ActionIcon, Divider, Group, MultiSelect, Paper, Stack, TagsInput, TextInput } from "@mantine/core";
import { IconTrash } from "@tabler/icons-react";
import type { Settings } from "../../../../shared/types";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { HelpField } from "../../design-system/composites/layout/HelpField";
import { jiraHost, repoValues, values } from "./options";
import styles from "./Settings.module.css";
import type { SourceProps } from "./types/form";

export function ProjectFields({
  form,
  spaces,
  opts,
  i,
  proj,
  onRemove,
}: SourceProps & { i: number; proj: Settings["projects"][number]; onRemove: () => void }) {
  const host = jiraHost(proj.jira_site);
  const siteProjOpts = (host ? opts[`jira_project:${host}`] : undefined) ?? opts.jira_project ?? [];
  const siteStatusOpts = (host ? opts[`jira_status:${host}`] : undefined) ?? opts.jira_status ?? [];
  return (
    <Paper withBorder p="sm">
      <Stack gap="xs">
        <Group align="flex-end" className={styles.editRow}>
          <TextInput label="Name" {...form.getInputProps(`projects.${i}.name`)} />
          <TextInput label="Shorthand" placeholder="e.g. ALP" {...form.getInputProps(`projects.${i}.shorthand`)} />
          <ActionIcon
            variant="subtle"
            color="danger"
            onClick={onRemove}
            aria-label={proj.name ? `Remove project ${proj.name}` : "Remove project"}
          >
            <IconTrash size={18} />
          </ActionIcon>
        </Group>
        <HelpField label="Keywords & tech stack" help="Used to match meetings and relevant alerts to this project.">
          {(id) => (
            <TagsInput id={id} placeholder="Press Enter after each" {...form.getInputProps(`projects.${i}.keywords`)} />
          )}
        </HelpField>
        <HelpField
          label="Google Chat spaces & group chats"
          help="Messages in these spaces are tagged with this project."
        >
          {(id) => (
            <MultiSelect
              id={id}
              data={values(proj.chat_spaces, spaces.data?.options)}
              {...form.getInputProps(`projects.${i}.chat_spaces`)}
            />
          )}
        </HelpField>
        <HelpField
          label="GitHub repositories"
          help="Repositories discovered by your runner token. PRs and review requests map to this project."
        >
          {(id) => (
            <MultiSelect
              id={id}
              data={repoValues(proj.github_repos, opts.github_repo)}
              {...form.getInputProps(`projects.${i}.github_repos`)}
            />
          )}
        </HelpField>
        <Divider label="Jira Cloud (optional, per-project site)" labelPosition="left" />
        <FieldGroup>
          <HelpField label="Jira site" help="Pin this site's token in runner secret JIRA_SITE or JIRA_SITES_JSON">
            {(id) => (
              <TextInput
                id={id}
                placeholder="https://your-site.atlassian.net"
                {...form.getInputProps(`projects.${i}.jira_site`)}
              />
            )}
          </HelpField>
          <HelpField label="Jira login email" help="Optional override for this Jira site">
            {(id) => (
              <TextInput id={id} placeholder="Uses work email" {...form.getInputProps(`projects.${i}.jira_email`)} />
            )}
          </HelpField>
        </FieldGroup>
        <FieldGroup>
          <HelpField label="Jira project keys" help="Empty uses the project shorthand">
            {(id) => (
              <TagsInput
                id={id}
                data={siteProjOpts.map((o) => o.value)}
                {...form.getInputProps(`projects.${i}.jira_project_keys`)}
              />
            )}
          </HelpField>
          <HelpField label="Handed-off statuses" help="Empty uses the default under Sources → Jira">
            {(id) => (
              <TagsInput
                id={id}
                data={siteStatusOpts.map((o) => o.value)}
                {...form.getInputProps(`projects.${i}.jira_handed_off_statuses`)}
              />
            )}
          </HelpField>
        </FieldGroup>
      </Stack>
    </Paper>
  );
}
