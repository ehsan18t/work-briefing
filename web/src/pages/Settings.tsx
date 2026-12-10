import {
  ActionIcon,
  Alert,
  Anchor,
  Autocomplete,
  Badge,
  Button,
  Code,
  CopyButton,
  Divider,
  Group,
  JsonInput,
  Loader,
  Modal,
  MultiSelect,
  NumberInput,
  Paper,
  PasswordInput,
  Select,
  Stack,
  Switch,
  Table,
  Tabs,
  TagsInput,
  Text,
  Textarea,
  TextInput,
  Title,
} from "@mantine/core";
import { useForm } from "@mantine/form";
import { useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Option, ProjectConfig, Settings } from "../../../shared/types";
import { ACTIVE_RUN, ApiError, api } from "../api";
import { CancelRunButton, useLatestRun } from "../components/RunStatus";
import { PageHeader } from "../components/ui";
import { RUN_COLOR, RUN_LABEL, SOURCE_LABEL, SOURCE_STATE, soon, when } from "../format";

const route = getRouteApi("/settings");
const ROLE_HELP: Record<string, string> = {
  work: "Your team's spaces: asks and promises become tasks",
  general: "Tasks only when you or your projects are named",
  announcement: "Decisions and changes; tasks only when you or your projects are named",
  info: "Knowledge to keep up with, such as status, advisories and release notes. Never a task unless you are named.",
  learning: "Articles, videos and tools shared for work",
};
const TIMEZONES = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : ["UTC"];

function Section({ title, children, description }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section className="wb-settings-section">
      <Stack gap="md">
        <div>
          <Title order={2}>{title}</Title>
          {description && (
            <Text size="sm" c="dimmed" mt={4}>
              {description}
            </Text>
          )}
        </div>
        <Stack gap="sm">{children}</Stack>
      </Stack>
    </section>
  );
}

/** Options listed live from Google with the user's grant, loaded on demand. */
function useGoogleOptions(kind: string) {
  const [q, setQ] = useState("");
  const query = useQuery({
    queryKey: ["google-options", kind, q],
    queryFn: () => api.googleOptions(kind, q),
    enabled: false,
    retry: false,
  });
  return { ...query, setQ, load: () => query.refetch() };
}

function PickerButton({ state, label }: { state: ReturnType<typeof useGoogleOptions>; label: string }) {
  return (
    <Group gap="xs">
      <Button size="xs" variant="light" loading={state.isFetching} onClick={() => state.load()}>
        {label}
      </Button>
      {state.error && (
        <Text size="xs" c="red">
          {state.error.message}
        </Text>
      )}
      {state.data && (
        <Text size="xs" c="dimmed">
          {state.data.options.length} found
        </Text>
      )}
    </Group>
  );
}

const EMPTY_PROJECT: ProjectConfig = {
  name: "",
  shorthand: "",
  keywords: [],
  chat_spaces: [],
  github_repos: [],
  jira_site: "",
  jira_email: "",
  jira_project_keys: [],
  jira_handed_off_statuses: [],
};

function jiraHost(url: string): string {
  try {
    const u = new URL(url.trim());
    return u.protocol === "https:" ? u.host.toLowerCase() : "";
  } catch {
    return "";
  }
}

function values(list: string[], options: Option[] | undefined): { value: string; label: string }[] {
  const seen = new Map<string, string>();
  for (const o of options ?? []) seen.set(o.value, o.label || o.value);
  for (const v of list) if (!seen.has(v)) seen.set(v, v);
  return [...seen].map(([value, label]) => ({ value, label }));
}

function repoValues(list: string[], options: Option[] | undefined): { value: string; label: string }[] {
  const seen = new Set<string>();
  for (const o of options ?? []) seen.add(o.value);
  for (const v of list) seen.add(v);
  return [...seen].map((value) => ({ value, label: value }));
}

function overridesText(map: Record<string, string>): string {
  return Object.entries(map)
    .map(([k, v]) => `${k} = ${v}`)
    .join("\n");
}

function parseOverrides(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function modelText(settings: Settings): string {
  return JSON.stringify({ profiles: settings.llm.profiles, models: settings.llm.models }, null, 2);
}

function parseLlmJson(
  text: string,
  fallback: Settings["llm"],
): { profiles: Settings["llm"]["profiles"]; models: Settings["llm"]["models"] } {
  try {
    const parsed = JSON.parse(text) as Partial<{
      profiles: Settings["llm"]["profiles"];
      models: Settings["llm"]["models"];
    }>;
    const profiles =
      parsed.profiles && typeof parsed.profiles === "object" && !Array.isArray(parsed.profiles)
        ? parsed.profiles
        : fallback.profiles;
    const models =
      parsed.models && typeof parsed.models === "object" && !Array.isArray(parsed.models)
        ? parsed.models
        : fallback.models;
    return { profiles, models };
  } catch {
    return { profiles: fallback.profiles, models: fallback.models };
  }
}

function SettingsForm({
  initial,
  defaults,
  version: initialVersion,
  needsSave,
}: {
  initial: Settings;
  defaults: Settings;
  version: number;
  needsSave: boolean;
}) {
  const qc = useQueryClient();
  const form = useForm<Settings>({ initialValues: initial });
  const [version, setVersion] = useState(initialVersion);
  const [models, setModels] = useState(() => modelText(initial));
  const [overrides, setOverrides] = useState(overridesText(initial.chat.user_name_overrides));
  const lastInitialVersion = useRef(initialVersion);
  useEffect(() => {
    if (initialVersion !== lastInitialVersion.current) {
      lastInitialVersion.current = initialVersion;
      const saved = form.getInitialValues();
      const hasDraft =
        form.isDirty() || models !== modelText(saved) || overrides !== overridesText(saved.chat.user_name_overrides);
      if (!hasDraft) {
        setVersion(initialVersion);
        form.setInitialValues(initial);
        form.setValues(initial);
        form.resetDirty(initial);
        setModels(modelText(initial));
        setOverrides(overridesText(initial.chat.user_name_overrides));
      }
    }
  }, [initial, initialVersion, form, models, overrides]);
  const discovered = useQuery({ queryKey: ["discovered"], queryFn: api.discovered });
  const spaces = useGoogleOptions("spaces");
  const calendars = useGoogleOptions("calendars");
  const folders = useGoogleOptions("folders");
  const opts = discovered.data?.options ?? {};
  const v = form.getValues();

  const save = useMutation({
    mutationFn: () => {
      let llm: { profiles: Settings["llm"]["profiles"]; models: Settings["llm"]["models"] };
      try {
        llm = JSON.parse(models);
      } catch {
        throw new Error("Model settings are not valid JSON.");
      }
      const values = form.getValues();
      const next: Settings = {
        ...values,
        llm: { ...values.llm, profiles: llm.profiles, models: llm.models },
        chat: { ...values.chat, user_name_overrides: parseOverrides(overrides) },
      };
      return api.saveSettings(next, version);
    },
    onSuccess: (d) => {
      setVersion(d.version);
      form.setInitialValues(d.settings);
      form.setValues(d.settings);
      form.resetDirty(d.settings);
      setModels(modelText(d.settings));
      setOverrides(overridesText(d.settings.chat.user_name_overrides));
      notifications.show({ color: "teal", message: "Settings saved. They apply from the next refresh." });
      qc.invalidateQueries({ queryKey: ["me"] });
      qc.invalidateQueries({ queryKey: ["settings"] });
      qc.invalidateQueries({ queryKey: ["brief"] });
      qc.invalidateQueries({ queryKey: ["money"] });
    },
    onError: (err: Error) => {
      if (err instanceof ApiError && err.status === 409) {
        notifications.show({
          color: "yellow",
          title: "Changed in another tab",
          message: "Reload the page to see them.",
        });
        return;
      }
      notifications.show({ color: "red", title: "Not saved", message: err.message, autoClose: 10_000 });
    },
  });

  const projectKeys = v.projects.map((p) => p.shorthand || p.name).filter(Boolean);
  const currentLlm = parseLlmJson(models, v.llm);
  const defaultProfiles: Record<string, unknown> = defaults.llm.profiles;
  const defaultModels: Record<string, unknown> = defaults.llm.models;
  const missingDefaultProfiles = Object.keys(defaultProfiles).filter((k) => !Object.hasOwn(currentLlm.profiles, k));
  const missingDefaultModels = Object.keys(defaultModels).filter((k) => !Object.hasOwn(currentLlm.models, k));
  const hasMissingLlmDefaults = missingDefaultProfiles.length > 0 || missingDefaultModels.length > 0;
  const addDefaultLlm = () => {
    const nextModels: Record<string, unknown> = { ...currentLlm.models };
    for (const k of missingDefaultModels) nextModels[k] = defaultModels[k];
    const nextProfiles: Record<string, unknown> = { ...currentLlm.profiles };
    for (const k of missingDefaultProfiles) nextProfiles[k] = defaultProfiles[k];
    setModels(JSON.stringify({ profiles: nextProfiles, models: nextModels }, null, 2));
  };
  const saved = form.getInitialValues();
  const dirty =
    form.isDirty() || models !== modelText(saved) || overrides !== overridesText(saved.chat.user_name_overrides);
  const saveBar = (dirty || needsSave || save.isPending) && (
    <Paper px="sm" py={6} radius="md" className="wb-save-bar">
      <Group justify="space-between" align="center" gap={8} wrap="nowrap">
        <Text size="xs" c="dimmed">
          {dirty ? "Unsaved changes" : "Applies on the next refresh"}
        </Text>
        <Button size="sm" onClick={() => save.mutate()} loading={save.isPending}>
          Save settings
        </Button>
      </Group>
    </Paper>
  );

  return (
    <>
      <Tabs.Panel value="profile">
        <Stack>
          <Section title="Profile" description="Used to tell requests to you apart from everyone else's.">
            <TextInput label="Name" {...form.getInputProps("user.name")} />
            <TagsInput
              label="Other names people use for you"
              description="Press Enter after each one"
              {...form.getInputProps("user.aliases")}
            />
            <TextInput
              label="Work email"
              description="Matches mail addressed to you; also the Jira login email by default"
              {...form.getInputProps("user.email")}
            />
            <Group grow className="wb-settings-fields">
              <Select label="Timezone" searchable data={TIMEZONES} {...form.getInputProps("user.timezone")} />
              <NumberInput
                label="Morning refresh hour"
                description="Local hour for the daily refresh"
                min={0}
                max={23}
                {...form.getInputProps("user.morning_hour")}
              />
            </Group>
          </Section>
          {saveBar}
        </Stack>
      </Tabs.Panel>

      <Tabs.Panel value="projects">
        <Stack>
          <Section
            title="Projects"
            description="Match requests to projects using chat spaces, repositories, Jira sites, and keywords."
          >
            <PickerButton state={spaces} label="Load spaces & group chats" />
            {v.projects.map((proj, i) => {
              const host = jiraHost(proj.jira_site);
              const siteProjOpts = (host ? opts[`jira_project:${host}`] : undefined) ?? opts.jira_project ?? [];
              const siteStatusOpts = (host ? opts[`jira_status:${host}`] : undefined) ?? opts.jira_status ?? [];
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity beyond their position
                <Paper key={i} radius="md" className="wb-project-fields">
                  <Stack gap="xs">
                    <Group align="flex-end" className="wb-project-name">
                      <TextInput label="Name" {...form.getInputProps(`projects.${i}.name`)} />
                      <TextInput
                        label="Shorthand"
                        placeholder="e.g. ALP"
                        {...form.getInputProps(`projects.${i}.shorthand`)}
                      />
                      <ActionIcon
                        variant="subtle"
                        color="red"
                        onClick={() => form.removeListItem("projects", i)}
                        aria-label={proj.name ? `Remove project ${proj.name}` : "Remove project"}
                      >
                        <IconTrash size={18} />
                      </ActionIcon>
                    </Group>
                    <TagsInput
                      label="Keywords & tech stack"
                      description="Used to match meetings and relevant alerts to this project."
                      placeholder="Press Enter after each"
                      {...form.getInputProps(`projects.${i}.keywords`)}
                    />
                    <MultiSelect
                      label="Google Chat spaces & group chats"
                      description="Messages in these spaces are tagged with this project."
                      searchable
                      data={values(proj.chat_spaces, spaces.data?.options)}
                      {...form.getInputProps(`projects.${i}.chat_spaces`)}
                    />
                    <MultiSelect
                      label="GitHub repositories"
                      description="Repositories discovered by your runner token. PRs and review requests map to this project."
                      searchable
                      data={repoValues(proj.github_repos, opts.github_repo)}
                      {...form.getInputProps(`projects.${i}.github_repos`)}
                    />
                    <Divider label="Jira Cloud (optional, per-project site)" labelPosition="left" />
                    <Group grow align="flex-start" className="wb-settings-fields">
                      <TextInput
                        label="Jira site"
                        placeholder="https://your-site.atlassian.net"
                        description="Pin this site's token in runner secret JIRA_SITE or JIRA_SITES_JSON"
                        {...form.getInputProps(`projects.${i}.jira_site`)}
                      />
                      <TextInput
                        label="Jira login email"
                        placeholder="Uses work email"
                        description="Optional override for this Jira site"
                        {...form.getInputProps(`projects.${i}.jira_email`)}
                      />
                    </Group>
                    <Group grow align="flex-start" className="wb-settings-fields">
                      <TagsInput
                        label="Jira project keys"
                        description="Empty uses the project shorthand"
                        data={siteProjOpts.map((o) => o.value)}
                        {...form.getInputProps(`projects.${i}.jira_project_keys`)}
                      />
                      <TagsInput
                        label="Handed-off statuses"
                        description="Empty uses the default under Sources -> Jira"
                        data={siteStatusOpts.map((o) => o.value)}
                        {...form.getInputProps(`projects.${i}.jira_handed_off_statuses`)}
                      />
                    </Group>
                  </Stack>
                </Paper>
              );
            })}
            <Button
              variant="light"
              size="xs"
              leftSection={<IconPlus size={14} />}
              onClick={() => form.insertListItem("projects", structuredClone(EMPTY_PROJECT))}
              w="fit-content"
            >
              Add project
            </Button>
          </Section>
          {saveBar}
        </Stack>
      </Tabs.Panel>

      <Tabs.Panel value="sources">
        <Stack>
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
            <Group grow className="wb-settings-fields">
              <NumberInput label="Max body characters" {...form.getInputProps("gmail.max_body_chars")} />
              <NumberInput label="Quota units per minute" {...form.getInputProps("gmail.max_units_per_minute")} />
            </Group>
          </Section>
          <Section title="Calendar">
            <Switch label="Read Calendar" {...form.getInputProps("calendar.enabled", { type: "checkbox" })} />
            <PickerButton state={calendars} label="List my calendars" />
            <MultiSelect
              label="Calendars"
              searchable
              data={values(v.calendar.calendar_ids, calendars.data?.options)}
              {...form.getInputProps("calendar.calendar_ids")}
            />
            <Group grow className="wb-settings-fields">
              <NumberInput label="Look back (days)" {...form.getInputProps("calendar.lookback_days")} />
              <NumberInput label="Look ahead (days)" {...form.getInputProps("calendar.lookahead_days")} />
            </Group>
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
                searchable
                data={values(v.chat.channels[role], spaces.data?.options)}
                {...form.getInputProps(`chat.channels.${role}`)}
              />
            ))}
            <Textarea
              label="Name overrides"
              description="One per line: email or user ID = display name"
              autosize
              minRows={2}
              value={overrides}
              onChange={(e) => setOverrides(e.currentTarget.value)}
            />
            <NumberInput label="Thread context messages" {...form.getInputProps("chat.thread_context_messages")} />
          </Section>
          <Section title="Meeting notes" description="Google Docs transcripts and Gemini notes from Drive.">
            <Switch
              label="Read meeting notes"
              {...form.getInputProps("drive_transcripts.enabled", { type: "checkbox" })}
            />
            <Switch
              label="Docs attached to calendar events"
              {...form.getInputProps("drive_transcripts.include_calendar_attachments", { type: "checkbox" })}
            />
            <Group align="flex-end">
              <TextInput
                placeholder="Folder name contains…"
                onChange={(e) => folders.setQ(e.currentTarget.value)}
                style={{ flex: 1 }}
              />
              <PickerButton state={folders} label="Search folders" />
            </Group>
            <MultiSelect
              label="Folders"
              searchable
              data={values(v.drive_transcripts.folder_ids, folders.data?.options)}
              {...form.getInputProps("drive_transcripts.folder_ids")}
            />
            <TagsInput label="Title keywords" {...form.getInputProps("drive_transcripts.title_keywords")} />
            <TagsInput
              label="Exclude title keywords"
              {...form.getInputProps("drive_transcripts.exclude_title_keywords")}
            />
            <NumberInput
              label="Minimum characters"
              {...form.getInputProps("drive_transcripts.min_substantive_chars")}
            />
          </Section>
          <Section
            title="GitHub"
            description="The token lives in your runner repository's secrets. Bind repositories to projects on the Projects tab; extra unassigned repos can still be listed below."
          >
            <Switch label="Read GitHub" {...form.getInputProps("github.enabled", { type: "checkbox" })} />
            <Group grow className="wb-settings-fields">
              <TextInput label="Your GitHub username" {...form.getInputProps("github.username")} />
              <NumberInput label="Look back (days)" {...form.getInputProps("github.lookback_days")} />
            </Group>
            <Switch
              label="Check reviews on open PRs"
              {...form.getInputProps("github.check_open_pr_reviews", { type: "checkbox" })}
            />
            {v.github.repos.map((_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity beyond their position
              <Group key={i} align="flex-end">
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
                  value={v.github.repos[i]?.project || null}
                  onChange={(p) => form.setFieldValue(`github.repos.${i}.project`, p ?? "")}
                />
                <ActionIcon
                  variant="subtle"
                  color="red"
                  mb={4}
                  onClick={() => form.removeListItem("github.repos", i)}
                  aria-label="Remove"
                >
                  <IconTrash size={18} />
                </ActionIcon>
              </Group>
            ))}
            <Button
              variant="light"
              size="xs"
              w="fit-content"
              leftSection={<IconPlus size={14} />}
              onClick={() => form.insertListItem("github.repos", { repo: "", project: "" })}
            >
              Add repository
            </Button>
          </Section>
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
            <TextInput
              label="Login email"
              description="Empty uses your work email"
              {...form.getInputProps("jira.email")}
            />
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
          {saveBar}
        </Stack>
      </Tabs.Panel>

      <Tabs.Panel value="model">
        <Stack>
          <Section
            title="Model"
            description="Gemini only. The key is GEMINI_API_KEY in your runner repository's secrets."
          >
            <Group grow className="wb-settings-fields">
              <Select label="Profile" data={Object.keys(currentLlm.profiles)} {...form.getInputProps("llm.profile")} />
              <NumberInput
                label="Retries for invalid replies"
                min={0}
                max={5}
                {...form.getInputProps("llm.max_validation_retries")}
              />
            </Group>
            {hasMissingLlmDefaults && (
              <Alert color="blue" variant="light" title="New built-in model defaults available">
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
                  <Button size="xs" variant="light" onClick={addDefaultLlm}>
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
              value={models}
              onChange={setModels}
            />
          </Section>
          {saveBar}
        </Stack>
      </Tabs.Panel>

      <Tabs.Panel value="brief">
        <Stack>
          <Section title="Brief">
            <NumberInput
              label="Closed-task history (days)"
              description="How long completed tasks stay visible to the AI"
              {...form.getInputProps("storage.completed_history_days")}
            />
          </Section>
          <Section title="Ranking" description="Tier sizes and day thresholds.">
            <Group grow className="wb-settings-fields">
              <NumberInput label="Now: most shown" {...form.getInputProps("ranking.now_max")} />
              <NumberInput label="Today: most shown" {...form.getInputProps("ranking.today_max")} />
            </Group>
            <Group grow className="wb-settings-fields">
              <NumberInput label="Due soon (days)" {...form.getInputProps("ranking.due_soon_days")} />
              <NumberInput label="This week (days)" {...form.getInputProps("ranking.week_days")} />
            </Group>
            <Group grow className="wb-settings-fields">
              <NumberInput label="Overdue becomes stale (days)" {...form.getInputProps("ranking.overdue_stale_days")} />
              <NumberInput label="Quiet becomes stale (days)" {...form.getInputProps("ranking.quiet_days")} />
            </Group>
            <Group grow className="wb-settings-fields">
              <NumberInput label="RSVP soon (days)" {...form.getInputProps("ranking.rsvp_days")} />
              <NumberInput label="FYI kept (days)" {...form.getInputProps("ranking.fyi_days")} />
              <NumberInput label="Group reviews from" {...form.getInputProps("ranking.group_reviews_from")} />
            </Group>
          </Section>
          {saveBar}
        </Stack>
      </Tabs.Panel>

      <Tabs.Panel value="notifications">
        <Stack>
          <TelegramCard />
          <Section
            title="Meeting reminders"
            description="Checked every minute. Meeting alerts always fire, even during quiet hours or outside work hours."
          >
            <Switch
              label="Enable all Telegram notifications"
              {...form.getInputProps("notifications.enabled", { type: "checkbox" })}
            />
            <Switch
              label="Send meeting reminders"
              {...form.getInputProps("notifications.meeting_reminders", { type: "checkbox" })}
            />
            <TagsInput
              label="Minutes before meeting"
              description="Type a number (1 to 180) and press Enter, e.g. 10, 5, 1"
              placeholder="Add minutes"
              value={(v.notifications?.meeting_minutes_before ?? [10, 1]).map(String)}
              onChange={(vals) => {
                const nums = vals.map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1 && n <= 180);
                form.setFieldValue(
                  "notifications.meeting_minutes_before",
                  [...new Set(nums)].sort((a, b) => b - a),
                );
              }}
            />
            <Switch
              label="Include open tasks, promises, and recent decisions on the first alert"
              {...form.getInputProps("notifications.meeting_context_on_first", { type: "checkbox" })}
            />
            <Switch
              label="Notify when a meeting is rescheduled, cancelled, or newly added today"
              description="Calendar syncs live every 5 minutes and verifies again right before each alert."
              {...form.getInputProps("notifications.calendar_change_alerts", { type: "checkbox" })}
            />
          </Section>

          <Section
            title="Daily digests & check-ins"
            description="All times use your profile timezone. Automatic digests respect quiet hours."
          >
            <Group grow className="wb-settings-fields" align="flex-end">
              <Switch
                label="Morning briefing digest"
                {...form.getInputProps("notifications.morning_digest", { type: "checkbox" })}
              />
              <TextInput label="Time" type="time" {...form.getInputProps("notifications.morning_time")} />
              <Switch
                label="Weekdays only"
                {...form.getInputProps("notifications.morning_weekdays_only", { type: "checkbox" })}
              />
            </Group>
            <Divider />
            <Group grow className="wb-settings-fields" align="flex-end">
              <Switch
                label="Midday urgent & overdue nudge"
                {...form.getInputProps("notifications.midday_nudge", { type: "checkbox" })}
              />
              <TextInput label="Time" type="time" {...form.getInputProps("notifications.midday_time")} />
              <Switch
                label="Weekdays only"
                {...form.getInputProps("notifications.midday_weekdays_only", { type: "checkbox" })}
              />
            </Group>
            <Divider />
            <Group grow className="wb-settings-fields" align="flex-end">
              <Switch
                label="End-of-day check-in"
                {...form.getInputProps("notifications.evening_checkin", { type: "checkbox" })}
              />
              <TextInput label="Time" type="time" {...form.getInputProps("notifications.evening_time")} />
              <Switch
                label="Weekdays only"
                {...form.getInputProps("notifications.evening_weekdays_only", { type: "checkbox" })}
              />
            </Group>
          </Section>

          <Section
            title="Quiet hours"
            description="Pauses automatic digests overnight. Meeting reminders and explicit custom reminders still fire."
          >
            <Group grow className="wb-settings-fields">
              <TextInput label="Quiet start" type="time" {...form.getInputProps("notifications.quiet_start")} />
              <TextInput label="Quiet end" type="time" {...form.getInputProps("notifications.quiet_end")} />
            </Group>
          </Section>

          <Section
            title="Telegram AI & Money alerts"
            description="Plain messages use Gemini 3.5 Flash Lite (500/day). Use /smart for Gemini 3.8 Flash."
          >
            <Switch
              label="Auto-parse plain Telegram messages, voice notes, and receipt photos (Flash Lite)"
              {...form.getInputProps("notifications.telegram_auto_ai", { type: "checkbox" })}
            />
            <Switch
              label="Bill soft & hard deadline reminders (with one-tap Paid / Snooze)"
              {...form.getInputProps("notifications.money_bill_alerts", { type: "checkbox" })}
            />
            <Switch
              label="Spending pace & savings-risk warnings"
              {...form.getInputProps("notifications.money_pace_alerts", { type: "checkbox" })}
            />
            <Switch
              label="Category budget 80% / 100% alerts with top drivers"
              {...form.getInputProps("notifications.money_budget_alerts", { type: "checkbox" })}
            />
            <Group grow className="wb-settings-fields" align="flex-end">
              <Switch
                label="Weekly money reflection & month-end rollover summary"
                {...form.getInputProps("notifications.money_weekly_digest", { type: "checkbox" })}
              />
              <Select
                label="Weekly reflection day"
                allowDeselect={false}
                data={[
                  { value: "0", label: "Sunday" },
                  { value: "1", label: "Monday" },
                  { value: "2", label: "Tuesday" },
                  { value: "3", label: "Wednesday" },
                  { value: "4", label: "Thursday" },
                  { value: "5", label: "Friday" },
                  { value: "6", label: "Saturday" },
                ]}
                value={String(v.notifications?.money_weekly_day ?? 5)}
                onChange={(val) => {
                  if (val !== null) form.setFieldValue("notifications.money_weekly_day", Number(val));
                }}
              />
            </Group>
            <Switch
              label="One-line Safe-to-Spend pulse after logging expenses"
              {...form.getInputProps("notifications.money_post_log_pulse", { type: "checkbox" })}
            />
          </Section>

          <Section
            title="Money preferences"
            description="Base currency, monthly savings target, and early-salary next-month assignment."
          >
            <Group grow className="wb-settings-fields">
              <TextInput
                label="Base currency (3-letter code)"
                maxLength={3}
                value={v.money?.currency ?? "BDT"}
                onChange={(e) => form.setFieldValue("money.currency", e.currentTarget.value.toUpperCase())}
              />
              <NumberInput
                label="Default monthly savings target"
                min={0}
                allowNegative={false}
                allowDecimal={false}
                value={
                  v.money?.default_monthly_savings_minor ? Math.round(v.money.default_monthly_savings_minor / 100) : ""
                }
                placeholder="0"
                onChange={(val) => {
                  if (val === "") {
                    form.setFieldValue("money.default_monthly_savings_minor", 0);
                    return;
                  }
                  const n = Number(val);
                  if (Number.isFinite(n) && n >= 0) {
                    form.setFieldValue("money.default_monthly_savings_minor", Math.round(n * 100));
                  }
                }}
              />
            </Group>
            <Group grow className="wb-settings-fields">
              <NumberInput
                label="Early salary cutoff day"
                description="Salary logged on/after this day auto-assigns to next month"
                min={1}
                max={28}
                {...form.getInputProps("money.early_salary_day")}
              />
              <NumberInput
                label="Budget cycle start day"
                min={1}
                max={28}
                {...form.getInputProps("money.cycle_start_day")}
              />
            </Group>
          </Section>
          {saveBar}
        </Stack>
      </Tabs.Panel>
    </>
  );
}

function TelegramCard() {
  const qc = useQueryClient();
  const tg = useQuery({ queryKey: ["telegram"], queryFn: api.telegram });
  const [linkCode, setLinkCode] = useState<{ command: string; deep_link: string; expires_at: string } | null>(null);
  const done = () => qc.invalidateQueries({ queryKey: ["telegram"] });

  const genCode = useMutation({
    mutationFn: api.createTelegramLinkToken,
    onSuccess: (data) => {
      setLinkCode(data);
      notifications.show({ color: "teal", message: "One-time link code generated (valid for 15 minutes)." });
    },
    onError: (err: Error) =>
      notifications.show({ color: "red", title: "Could not create link code", message: err.message }),
  });
  const test = useMutation({
    mutationFn: api.testTelegram,
    onSuccess: () => notifications.show({ color: "teal", message: "Test message sent to Telegram." }),
    onError: (err: Error) => notifications.show({ color: "red", title: "Send failed", message: err.message }),
  });
  const unlink = useMutation({
    mutationFn: api.disconnectTelegram,
    onSuccess: () => {
      setLinkCode(null);
      notifications.show({ message: "Telegram disconnected." });
      done();
    },
    onError: (err: Error) => notifications.show({ color: "red", title: "Failed", message: err.message }),
  });

  const conn = tg.data?.telegram;
  return (
    <Section
      title="Telegram bot"
      description="Receive meeting alerts, digests, timed reminders, and run /ai text or voice capture in a private chat."
    >
      {tg.isPending && <Loader size="sm" />}
      {tg.error && (
        <Alert color="red" title="Could not load Telegram status">
          <Group justify="space-between" align="center" gap="xs">
            <Text size="xs">{tg.error.message}</Text>
            <Button size="compact-xs" variant="light" color="red" onClick={() => tg.refetch()}>
              Retry
            </Button>
          </Group>
        </Alert>
      )}
      {conn && (
        <>
          <Group gap="xs" wrap="wrap">
            <Badge color={conn.connected ? "teal" : "orange"} variant="light">
              {conn.connected ? "Connected" : "Not linked"}
            </Badge>
            {conn.connected && (
              <Text size="sm" c="dimmed">
                {[conn.first_name, conn.username ? `@${conn.username}` : "", `chat ${conn.chat_id}`]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            )}
          </Group>
          {conn.connected ? (
            <Group gap="xs">
              <Button size="xs" variant="light" loading={test.isPending} onClick={() => test.mutate()}>
                Send test message
              </Button>
              <Button size="xs" variant="subtle" color="red" loading={unlink.isPending} onClick={() => unlink.mutate()}>
                Disconnect
              </Button>
            </Group>
          ) : (
            <Stack gap="xs">
              <Group gap="xs" wrap="wrap">
                <Button
                  size="sm"
                  loading={genCode.isPending}
                  disabled={!conn.bot_configured}
                  onClick={() => genCode.mutate()}
                >
                  {linkCode ? "Regenerate link code" : "Generate link code"}
                </Button>
                {linkCode && (
                  <Button size="sm" variant="default" loading={tg.isFetching} onClick={() => tg.refetch()}>
                    Check connection
                  </Button>
                )}
              </Group>
              {!conn.bot_configured && (
                <Text size="xs" c="dimmed">
                  TELEGRAM_BOT_TOKEN is not configured on this Worker yet.
                </Text>
              )}
              {linkCode && (
                <Stack gap={6}>
                  <Text size="xs" c="dimmed">
                    Open a private chat with your bot and send this one-time command (valid for 15 minutes):
                  </Text>
                  <Group gap="xs" wrap="wrap">
                    <Code>{linkCode.command}</Code>
                    <CopyButton value={linkCode.command}>
                      {({ copied, copy }) => (
                        <Button size="xs" variant="light" onClick={copy}>
                          {copied ? "Copied" : "Copy command"}
                        </Button>
                      )}
                    </CopyButton>
                    {linkCode.deep_link && (
                      <Button
                        size="xs"
                        variant="light"
                        color="teal"
                        component="a"
                        href={linkCode.deep_link}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open in Telegram
                      </Button>
                    )}
                  </Group>
                </Stack>
              )}
            </Stack>
          )}
        </>
      )}
    </Section>
  );
}

function Reveal({
  title,
  value,
  onClose,
  extra,
}: {
  title: string;
  value: string;
  extra?: ReactNode;
  onClose: () => void;
}) {
  return (
    <Modal opened onClose={onClose} title={title} size="lg">
      <Stack>
        <Alert color="yellow">Shown once. Copy it into your runner repository's secrets or your bot now.</Alert>
        {extra}
        <Code block style={{ wordBreak: "break-all", whiteSpace: "pre-wrap" }}>
          {value}
        </Code>
        <CopyButton value={value}>
          {({ copied, copy }) => (
            <Button onClick={copy} color={copied ? "teal" : "brand"}>
              {copied ? "Copied" : "Copy"}
            </Button>
          )}
        </CopyButton>
      </Stack>
    </Modal>
  );
}

function Connections() {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  const tz = me.data?.timezone ?? qc.getQueryData<{ timezone?: string }>(["brief"])?.timezone;
  const runs = useQuery({ queryKey: ["runs"], queryFn: api.runs });
  const { refresh } = useLatestRun();
  const [reveal, setReveal] = useState<{ title: string; value: string; extra?: ReactNode } | null>(null);
  const [repo, setRepo] = useState("");
  const repoSeeded = useRef(false);
  const [token, setToken] = useState("");
  const [debugOpen, setDebugOpen] = useState(false);
  const [backfill, setBackfill] = useState(30);
  const onError = (err: Error) =>
    notifications.show({ color: "red", title: "Failed", message: err.message, autoClose: 10_000 });
  const done = () => qc.invalidateQueries({ queryKey: ["me"] });

  const saveRunner = useMutation({
    mutationFn: () => api.saveRunner(repo, token),
    onSuccess: () => {
      setToken("");
      notifications.show({ color: "teal", message: "Runner repository connected." });
      done();
    },
    onError,
  });
  const removeRunner = useMutation({ mutationFn: api.removeRunner, onSuccess: done, onError });
  const disconnect = useMutation({ mutationFn: api.disconnectGoogle, onSuccess: done, onError });
  const jobKey = useMutation({
    mutationFn: () => api.rotateKey("job"),
    onSuccess: (d) => {
      setReveal({ title: "BRIEFING_JOB_KEY", value: d.key });
      done();
    },
    onError,
  });
  const botKey = useMutation({
    mutationFn: () => api.rotateKey("bot"),
    onSuccess: (d) => {
      setReveal({
        title: "Bot key",
        value: d.key,
        extra: (
          <Text size="sm">
            MCP URL: <Code>{me.data?.mcp_url}</Code>. Send the key as <Code>Authorization: Bearer &lt;key&gt;</Code>.
          </Text>
        ),
      });
      done();
    },
    onError,
  });
  const disableBot = useMutation({
    mutationFn: api.disableBot,
    onSuccess: () => {
      notifications.show({ message: "Bot access is off." });
      done();
    },
    onError,
  });
  const dbToken = useMutation({
    mutationFn: (revokeOthers: boolean) => api.databaseToken(revokeOthers),
    onSuccess: (d, revokeOthers) => {
      setReveal({
        title: "TURSO_AUTH_TOKEN",
        value: d.token,
        extra: (
          <Text size="sm">
            TURSO_DATABASE_URL: <Code>{d.url}</Code>. Expires {d.expires}.
            {revokeOthers ? " Every earlier token for your database has stopped working." : ""}
          </Text>
        ),
      });
      done();
    },
    onError,
  });

  useEffect(() => {
    const connected = me.data?.runner?.repo ?? "";
    if (connected && !repoSeeded.current) {
      setRepo(connected);
      repoSeeded.current = true;
    } else if (!connected) {
      repoSeeded.current = false;
    }
  }, [me.data?.runner?.repo]);

  if (!me.data) return <Loader />;
  const m = me.data;
  const setup = `https://github.com/${m.upstream}/blob/main/docs/RUNNER_SETUP.md`;
  return (
    <Stack>
      {reveal && <Reveal {...reveal} onClose={() => setReveal(null)} />}
      <Section
        title="Google"
        description="Read-only access to the sources you turned on. The website keeps the grant; refreshes get short-lived tokens."
      >
        <Group>
          <Badge color={m.google.status === "connected" ? "teal" : "orange"} variant="light">
            {m.google.status.replace("_", " ")}
          </Badge>
          {m.google.email && <Text size="sm">{m.google.email}</Text>}
        </Group>
        <Group>
          <Button component="a" href="/auth/google/start?mode=connect">
            {m.google.status === "connected" ? "Reconnect Google" : "Connect Google"}
          </Button>
          {m.google.status !== "disconnected" && (
            <Button variant="subtle" color="red" loading={disconnect.isPending} onClick={() => disconnect.mutate()}>
              Disconnect
            </Button>
          )}
        </Group>
        <Text size="xs" c="dimmed">
          Turn sources on or off under Sources first: the connection asks only for the scopes they need.
        </Text>
      </Section>

      <Section
        title="Runner repository"
        description="Your copy of the project on GitHub, whose Actions run your refreshes."
      >
        <Anchor href={setup} target="_blank" rel="noreferrer" size="sm">
          Setup guide
        </Anchor>
        {m.runner && (
          <Group>
            <Badge color={m.runner.status === "ok" ? "teal" : "orange"} variant="light">
              {m.runner.status === "ok" ? "connected" : "reconnect"}
            </Badge>
            <Anchor href={`https://github.com/${m.runner.repo}/actions`} target="_blank" rel="noreferrer" size="sm">
              {m.runner.repo}
            </Anchor>
            {m.runner.token_expires && (
              <Text size="xs" c="dimmed">
                token expires {m.runner.token_expires}
              </Text>
            )}
          </Group>
        )}
        <Group align="flex-end" wrap="wrap">
          <TextInput
            label="Repository"
            placeholder="you/work-briefing"
            value={repo}
            onChange={(e) => setRepo(e.currentTarget.value)}
          />
          <PasswordInput
            label="Dispatch token"
            description="Fine-grained: this repository only, Actions read and write"
            value={token}
            onChange={(e) => setToken(e.currentTarget.value)}
            style={{ flex: 1, minWidth: 240 }}
          />
          <Button loading={saveRunner.isPending} disabled={!repo || !token} onClick={() => saveRunner.mutate()}>
            {m.runner ? "Replace" : "Connect"}
          </Button>
          {m.runner && (
            <Button variant="subtle" color="red" onClick={() => removeRunner.mutate()}>
              Remove
            </Button>
          )}
        </Group>
      </Section>

      <Section
        title="Runner secrets"
        description="Add these to the runner repository: Settings → Secrets and variables → Actions."
      >
        <dl className="wb-secret-list">
          <div>
            <dt>
              <Code>BRIEFING_API_URL</Code>
            </dt>
            <dd>
              <Code>{m.app_url}</Code>
            </dd>
          </div>
          <div>
            <dt>
              <Code>BRIEFING_JOB_KEY</Code>
            </dt>
            <dd>{m.keys.job_key_at ? `Created ${when(m.keys.job_key_at, tz)}` : "Not created"}</dd>
            <dd>
              <Button size="xs" variant="light" loading={jobKey.isPending} onClick={() => jobKey.mutate()}>
                {m.keys.job_key_at ? "Rotate" : "Create"}
              </Button>
            </dd>
          </div>
          <div>
            <dt>
              <Code>TURSO_DATABASE_URL</Code>, <Code>TURSO_AUTH_TOKEN</Code>
            </dt>
            <dd>
              {m.keys.db_token_at ? `Last revealed ${when(m.keys.db_token_at, tz)}` : "Not revealed"}
              {m.keys.db_token_expires && (
                <Text size="xs" c={soon(m.keys.db_token_expires) ? "red" : "dimmed"}>
                  expires {m.keys.db_token_expires}
                </Text>
              )}
            </dd>
            <dd>
              <Group gap={4}>
                <Button size="xs" variant="light" loading={dbToken.isPending} onClick={() => dbToken.mutate(false)}>
                  New token
                </Button>
                <Button
                  size="xs"
                  variant="subtle"
                  color="red"
                  loading={dbToken.isPending}
                  onClick={() => {
                    if (
                      window.confirm(
                        "Revoke every database token, including the one in your runner repository, and create a new one? Refreshes fail until you update TURSO_AUTH_TOKEN.",
                      )
                    )
                      dbToken.mutate(true);
                  }}
                >
                  Revoke all
                </Button>
              </Group>
            </dd>
          </div>
          <div>
            <dt>
              <Code>BRIEFING_GITHUB_TOKEN</Code>, <Code>JIRA_API_TOKEN</Code>, <Code>JIRA_SITE</Code> (or{" "}
              <Code>JIRA_SITES_JSON</Code>), <Code>GEMINI_API_KEY</Code>
            </dt>
            <dd>Use your own tokens. See the setup guide.</dd>
          </div>
        </dl>
      </Section>

      <Section title="Bot (MCP)" description="One URL for any MCP client that can send a bearer header.">
        <Group gap="xs" wrap="nowrap">
          <Code style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>{m.mcp_url}</Code>
          <CopyButton value={m.mcp_url}>
            {({ copied, copy }) => (
              <Button size="xs" variant={copied ? "filled" : "light"} color={copied ? "teal" : "brand"} onClick={copy}>
                {copied ? "Copied" : "Copy URL"}
              </Button>
            )}
          </CopyButton>
        </Group>
        <Group gap="xs">
          <Badge color={m.keys.bot_key_at ? "teal" : "gray"} variant="light">
            {m.keys.bot_key_at ? "on" : "off"}
          </Badge>
          <Text size="sm">
            {m.keys.bot_key_at ? `Key created ${when(m.keys.bot_key_at, tz)}` : "No key: bots cannot connect"}
          </Text>
          <Button size="xs" variant="light" loading={botKey.isPending} onClick={() => botKey.mutate()}>
            {m.keys.bot_key_at ? "Rotate key" : "Create key"}
          </Button>
          {m.keys.bot_key_at && (
            <Button
              size="xs"
              variant="subtle"
              color="red"
              loading={disableBot.isPending}
              onClick={() => {
                if (
                  window.confirm(
                    "Turn bot access off? The current key stops working now. Create a key to turn it on again.",
                  )
                )
                  disableBot.mutate();
              }}
            >
              Turn off
            </Button>
          )}
        </Group>
        <Text size="xs" c="dimmed">
          The bot sends the key as <Code>Authorization: Bearer &lt;key&gt;</Code>; it never goes in the URL. Rotating or
          turning off stops the old key on its next request.
        </Text>
      </Section>

      <Section title="Runs" description="Recent refreshes and how each source went.">
        <Group align="flex-end">
          <NumberInput
            label="Backfill"
            description="Read this many days back, then process"
            min={1}
            max={90}
            w={200}
            value={backfill}
            onChange={(v) => setBackfill(typeof v === "number" ? v : 30)}
          />
          <Button
            variant="light"
            size="sm"
            loading={refresh.isPending}
            onClick={() => refresh.mutate({ backfillDays: backfill })}
          >
            Backfill now
          </Button>
          <Button variant="default" size="sm" onClick={() => setDebugOpen(true)}>
            Run once with debug logs
          </Button>
        </Group>
        <Text size="xs" c="dimmed">
          A backfill reads every source from that day on. Model quota caps how much is processed per day; the rest waits
          for the next refresh.
        </Text>
        <Modal opened={debugOpen} onClose={() => setDebugOpen(false)} title="Run once with debug logs">
          <Stack>
            <Alert color="red">
              The run's GitHub Actions log is public. Debug mode prints titles, provider errors and tracebacks from your
              data. Use it with a test account.
            </Alert>
            <Button
              color="red"
              onClick={() => {
                refresh.mutate({ debug: true });
                setDebugOpen(false);
              }}
            >
              Start a debug run
            </Button>
          </Stack>
        </Modal>
        {runs.data?.runs.length ? (
          <Table.ScrollContainer minWidth={560}>
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Started</Table.Th>
                  <Table.Th>State</Table.Th>
                  <Table.Th>Sources</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {runs.data.runs.map((r) => (
                  <Table.Tr key={r.id}>
                    <Table.Td>
                      <Anchor
                        size="sm"
                        renderRoot={(props) => <Link {...props} to="/runs/$runId" params={{ runId: r.id }} />}
                      >
                        {when(r.created_at, tz)}
                      </Anchor>
                      <Text size="xs" c="dimmed">
                        {r.trigger}
                        {r.debug ? " · debug" : ""}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Badge color={RUN_COLOR[r.state] ?? "gray"} variant="light">
                        {RUN_LABEL[r.state] ?? r.state}
                      </Badge>
                      <Anchor
                        ml="xs"
                        size="xs"
                        renderRoot={(props) => <Link {...props} to="/runs/$runId" params={{ runId: r.id }} />}
                      >
                        details
                      </Anchor>
                      {ACTIVE_RUN.includes(r.state) && <CancelRunButton id={r.id} />}
                      {r.problem && (
                        <Text size="xs" c="dimmed">
                          {r.problem}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      <Group gap={4}>
                        {Object.entries(r.sources).map(([name, s]) => (
                          <Badge
                            key={name}
                            size="xs"
                            variant="light"
                            color={SOURCE_STATE[s.state]?.color ?? "red"}
                            title={s.detail}
                          >
                            {SOURCE_LABEL[name] ?? name}
                          </Badge>
                        ))}
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        ) : (
          <Text size="sm" c="dimmed">
            No runs yet.
          </Text>
        )}
      </Section>
    </Stack>
  );
}

const settingSections = [
  { value: "profile", label: "Profile" },
  { value: "projects", label: "Projects" },
  { value: "sources", label: "Sources" },
  { value: "model", label: "Model" },
  { value: "brief", label: "Brief" },
  { value: "notifications", label: "Notifications" },
  { value: "connections", label: "Connections" },
];

export function SettingsPage() {
  const search = route.useSearch();
  const navigate = useNavigate();
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  const settings = useQuery({
    queryKey: ["settings", me.data?.user.email],
    queryFn: api.settings,
    enabled: Boolean(me.data),
    staleTime: 10_000,
  });
  const tab = settingSections.find(({ value }) => value === search.tab)?.value ?? "profile";
  const chooseSection = (t: string | null) =>
    navigate({ to: "/settings", search: (prev) => ({ ...prev, tab: t ?? "profile" }) });
  const useSectionPicker = useMediaQuery("(max-width: 47.99em)", false, { getInitialValueInEffect: false });
  return (
    <div className="wb-page wb-settings">
      <PageHeader title="Settings" />
      <Tabs
        value={tab}
        onChange={chooseSection}
        keepMounted
        variant="unstyled"
        orientation="vertical"
        className="wb-settings-tabs"
      >
        <div className="wb-view-index">
          <Tabs.List aria-label="Settings sections">
            {settingSections.map(({ value, label }) => (
              <Tabs.Tab key={value} value={value}>
                {label}
              </Tabs.Tab>
            ))}
          </Tabs.List>
        </div>
        <div className="wb-settings-content">
          {useSectionPicker && (
            <Select
              className="wb-settings-picker"
              aria-label="Settings section"
              value={tab}
              onChange={chooseSection}
              data={settingSections}
              allowDeselect={false}
            />
          )}
          {settings.isPending && <Loader size="sm" />}
          {settings.error && <Alert color="red">{settings.error.message}</Alert>}
          {settings.data?.invalid && (
            <Alert color="red" title="Your saved settings could not be read">
              {settings.data.invalid} The form shows the defaults, and the brief uses them for now. Saving replaces your
              saved settings with what the form shows, so check every tab first.
            </Alert>
          )}
          {settings.data && (
            <SettingsForm
              initial={settings.data.settings}
              defaults={settings.data.defaults}
              version={settings.data.version}
              needsSave={me.data?.settings_saved === false || Boolean(settings.data.invalid)}
            />
          )}
          <Tabs.Panel value="connections">
            <Connections />
          </Tabs.Panel>
        </div>
      </Tabs>
    </div>
  );
}
