import {
  Alert,
  Anchor,
  Breadcrumbs,
  Button,
  Checkbox,
  Container,
  Divider,
  Grid,
  Group,
  Loader,
  Menu,
  Modal,
  Notification,
  Paper,
  Progress,
  SegmentedControl,
  Skeleton,
  Stack,
  Tabs,
  Text,
  Title,
} from "@mantine/core";
import {
  IconAlertCircle,
  IconChartBar,
  IconCheck,
  IconChevronDown,
  IconClipboardText,
  IconEye,
  IconFileText,
  IconLink,
  IconListCheck,
  IconSparkles,
} from "@tabler/icons-react";
import type { PreviewState } from "../types/PreviewState";
import { entries } from "./constants/entries";
import { useHandoff } from "./hooks/useHandoff";
import styles from "./Interaction.module.css";
import { People } from "./People";
import { Privacy } from "./Privacy";

const centered = "tw:flex tw:items-center tw:justify-center tw:min-h-target";
const icons = { notes: IconFileText, next: IconListCheck, links: IconLink };

export function Interaction({ state }: { state: PreviewState }) {
  const draft = useHandoff(state);
  if (state === "loading") {
    return (
      <Stack role="status">
        <Group>
          <Loader aria-hidden="true" size="sm" />
          Preparing sample sections…
        </Group>
        <Skeleton height="var(--wb-target)" aria-hidden="true" />
      </Stack>
    );
  }
  if (draft.failed) {
    return (
      <Alert color="red" title="Sample unavailable" icon={<IconAlertCircle aria-hidden="true" />}>
        <Stack align="start">
          The draft could not be opened.
          <Button variant="outline" onClick={draft.recover}>
            Retry locally
          </Button>
        </Stack>
      </Alert>
    );
  }
  return (
    <Container size="34rem" px={0}>
      <Stack gap="lg">
        <div>
          <Group justify="space-between">
            <Text size="xs" className="tw:text-accent tw:font-bold tw:uppercase tw:tracking-widest">
              Team update
            </Text>
            <Privacy />
          </Group>
          <Title order={3} size="h1">
            {state === "long" ? "Weekly handoff for international research and partnerships" : "Weekly handoff"}
          </Title>
        </div>
        <Tabs
          defaultValue="draft"
          variant="pills"
          classNames={{
            tab: `${styles.tab} tw:justify-center tw:min-h-target tw:text-muted`,
            tabLabel: "tw:flex-none",
          }}
        >
          <Paper className="tw:rounded-xl tw:bg-surface tw:p-1">
            <Tabs.List aria-label="Handoff" grow>
              <Tabs.Tab
                ref={draft.focusDraft}
                value="draft"
                leftSection={<IconClipboardText size={18} aria-hidden="true" />}
              >
                Draft
              </Tabs.Tab>
              <Tabs.Tab value="progress" leftSection={<IconChartBar size={18} aria-hidden="true" />}>
                Progress
              </Tabs.Tab>
            </Tabs.List>
          </Paper>
          <Tabs.Panel value="draft" pt="lg">
            <Group justify="space-between" mb="md">
              <Checkbox
                label="Include all"
                checked={draft.complete}
                indeterminate={!draft.complete && draft.selection.length > 0}
                disabled={draft.locked}
                onChange={draft.toggleAll}
              />
              <Menu returnFocus>
                <Menu.Target>
                  <Button
                    variant="outline"
                    disabled={draft.locked}
                    rightSection={<IconChevronDown size={16} aria-hidden="true" />}
                  >
                    Presets
                  </Button>
                </Menu.Target>
                <Menu.Dropdown>
                  <Menu.Item leftSection={<IconSparkles size={18} aria-hidden="true" />} onClick={draft.suggest}>
                    Recommended
                  </Menu.Item>
                  <Menu.Item leftSection={<IconLink size={18} aria-hidden="true" />} onClick={draft.references}>
                    References only
                  </Menu.Item>
                  <Menu.Item>Cancel</Menu.Item>
                </Menu.Dropdown>
              </Menu>
            </Group>
            <Checkbox.Group label="Sections" value={draft.selection} onChange={draft.choose} disabled={draft.locked}>
              {entries.map(({ id, title }) => {
                const Icon = icons[id];
                return (
                  <Checkbox
                    key={id}
                    value={id}
                    labelPosition="left"
                    label={
                      <>
                        <Icon size={20} aria-hidden="true" />
                        {title}
                      </>
                    }
                  />
                );
              })}
            </Checkbox.Group>
          </Tabs.Panel>
          <Tabs.Panel value="progress" pt="lg">
            <Stack>
              <Text>
                {draft.selection.length} of {entries.length} sections included
              </Text>
              <Progress
                aria-label="Sections included"
                classNames={{ root: styles.track, section: styles.fill }}
                value={Math.round((draft.selection.length * 100) / entries.length)}
              />
            </Stack>
          </Tabs.Panel>
        </Tabs>
        <Divider color="var(--wb-rule)" />
        <Grid align="center">
          <Grid.Col span={{ base: 12, sm: 6 }}>
            <Text size="sm" className="tw:text-muted" role="status">
              {draft.locked
                ? "Selection locked."
                : draft.saved
                  ? "Edit a section to revise this draft."
                  : draft.selection.length
                    ? "Preview before keeping this draft."
                    : "No sections selected."}
            </Text>
          </Grid.Col>
          <Grid.Col span={{ base: 12, sm: 6 }}>
            <Button.Group aria-label="Draft actions" className="tw:sm:justify-end">
              <Button onClick={draft.modal.open} leftSection={<IconEye size={18} aria-hidden="true" />}>
                Preview
              </Button>
              <People />
            </Button.Group>
          </Grid.Col>
        </Grid>
        {draft.saved && (
          <Notification
            role="status"
            withCloseButton={false}
            icon={<IconCheck size={18} color="var(--wb-on-accent)" aria-hidden="true" />}
            className="tw:bg-surface"
            withBorder={false}
          >
            Draft kept in this preview only.
          </Notification>
        )}
      </Stack>
      <Modal
        opened={draft.preview}
        onClose={draft.modal.close}
        title="Draft preview"
        classNames={{ content: "tw:bg-surface", header: "tw:bg-surface" }}
        closeButtonProps={{ "aria-label": "Close draft preview", iconSize: 22 }}
      >
        <Stack>
          <Breadcrumbs>
            <Anchor component="button" className={centered} onClick={draft.modal.close}>
              Handoff
            </Anchor>
            <Text aria-current="page">Preview</Text>
          </Breadcrumbs>
          <SegmentedControl
            aria-label="Preview detail"
            data={["Brief", "Full"]}
            value={draft.format}
            onChange={draft.setFormat}
            className="tw:bg-canvas"
            classNames={{
              label: `${styles.segment} ${centered} tw:text-muted`,
              indicator: "tw:bg-tint tw:shadow-none",
            }}
          />
          {!draft.selected.length && <Text>Select sections in Draft to include them here.</Text>}
          {draft.selected.map(({ id, title, detail }) => (
            <div key={id}>
              <Text className="tw:font-semibold">{title}</Text>
              {draft.format === "Full" && <Text className="tw:text-muted">{detail}</Text>}
            </div>
          ))}
          <Group>
            <Button onClick={draft.keep} disabled={draft.locked || !draft.selected.length}>
              Keep draft
            </Button>
            <Button
              variant="subtle"
              color="red"
              c="var(--wb-danger)"
              onClick={draft.clear}
              disabled={draft.locked || !draft.selected.length}
            >
              Clear selection
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Container>
  );
}
