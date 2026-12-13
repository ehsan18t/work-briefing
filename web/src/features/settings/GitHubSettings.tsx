import { ActionIcon, Autocomplete, Button, Group, Select, Switch, Text, TextInput } from "@mantine/core";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { useRepositories } from "./hooks/useRepositories";
import { Section } from "./Section";
import styles from "./Settings.module.css";
import { integerInput } from "./settingsIntegers";
import type { SourceProps } from "./types/form";

export function GitHubSettings({ form, opts }: Pick<SourceProps, "form" | "opts">) {
  const { projectKeys, hasLongProjectKey, addRepo, removeRepo, assign } = useRepositories({ form });
  return (
    <Section
      title="GitHub"
      description="The token lives in your runner repository's secrets. Bind repositories to projects on the Projects tab; extra unassigned repos can still be listed below."
    >
      <Switch label="Read GitHub" {...form.getInputProps("github.enabled", { type: "checkbox" })} />
      <FieldGroup>
        <TextInput label="Your GitHub username" {...form.getInputProps("github.username")} />
        <TextInput {...integerInput(form, "github.lookback_days")} />
      </FieldGroup>
      <Switch
        label="Check reviews on open PRs"
        {...form.getInputProps("github.check_open_pr_reviews", { type: "checkbox" })}
      />
      {hasLongProjectKey && (
        <Text size="sm" c="dimmed">
          Some projects are hidden. To list them here, set a shorthand of 20 characters or fewer on the Projects tab.
        </Text>
      )}
      {form.values.github.repos.map((repo, i) => (
        <Group key={repo.rowId} className={styles.editRow} align="flex-end">
          <Autocomplete
            label="Repository"
            placeholder="owner/repo"
            style={{ flex: 2 }}
            data={(opts.github_repo ?? []).map((o) => o.value)}
            {...form.getInputProps(`github.repos.${i}.repo`)}
          />
          <Select
            label="Project"
            clearable
            style={{ flex: 1 }}
            data={projectKeys}
            value={repo.project || null}
            onChange={(p) => assign(i, p)}
          />
          <ActionIcon variant="subtle" color="danger" onClick={() => removeRepo(i)} aria-label="Remove repository">
            <IconTrash size={18} />
          </ActionIcon>
        </Group>
      ))}
      <Button variant="light" w="fit-content" leftSection={<IconPlus size={14} />} onClick={addRepo}>
        Add repository
      </Button>
    </Section>
  );
}
