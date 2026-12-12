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
import type { PreviewState } from "../types/PreviewState";
import { entries } from "./constants/entries";
import { useHandoff } from "./hooks/useHandoff";
import styles from "./Interaction.module.css";
import { People } from "./People";
import { Privacy } from "./Privacy";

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
      <Alert color="red" title="Sample unavailable">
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
    <Container size="var(--wb-measure)" px={0}>
      <Paper p="md" bg="var(--wb-surface)">
        <Stack>
          <Group justify="space-between">
            <Title order={3}>
              {state === "long" ? "Weekly handoff for international research and partnerships" : "Weekly handoff"}
            </Title>
            <Privacy />
          </Group>
          <Tabs defaultValue="draft">
            <Tabs.List aria-label="Handoff">
              <Tabs.Tab ref={draft.focusDraft} value="draft" mih="var(--wb-target)">
                Draft
              </Tabs.Tab>
              <Tabs.Tab value="progress" mih="var(--wb-target)">
                Progress
              </Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="draft" pt="sm">
              <Group justify="space-between">
                <Checkbox
                  label="Include all"
                  checked={draft.complete}
                  indeterminate={!draft.complete && draft.selection.length > 0}
                  disabled={draft.locked}
                  onChange={draft.toggleAll}
                />
                <Menu returnFocus>
                  <Menu.Target>
                    <Button variant="outline" disabled={draft.locked}>
                      Presets
                    </Button>
                  </Menu.Target>
                  <Menu.Dropdown>
                    <Menu.Item mih="var(--wb-target)" onClick={draft.suggest}>
                      Recommended
                    </Menu.Item>
                    <Menu.Item mih="var(--wb-target)" onClick={draft.references}>
                      References only
                    </Menu.Item>
                    <Menu.Item mih="var(--wb-target)">Cancel</Menu.Item>
                  </Menu.Dropdown>
                </Menu>
              </Group>
              <Checkbox.Group label="Sections" value={draft.selection} onChange={draft.choose} disabled={draft.locked}>
                {entries.map(({ id, title }) => (
                  <Checkbox key={id} value={id} label={title} />
                ))}
              </Checkbox.Group>
            </Tabs.Panel>
            <Tabs.Panel value="progress" pt="md">
              <Stack>
                <Text>
                  {draft.selection.length} of {entries.length} sections included
                </Text>
                <Progress
                  aria-label="Sections included"
                  value={Math.round((draft.selection.length * 100) / entries.length)}
                />
              </Stack>
            </Tabs.Panel>
          </Tabs>
          <Divider />
          <Grid align="center">
            <Grid.Col span={{ base: 12, sm: 6 }}>
              <Text size="sm" c="dimmed" role="status">
                {draft.locked
                  ? "Selection locked."
                  : draft.selection.length
                    ? "Preview before keeping this draft."
                    : "No sections selected."}
              </Text>
            </Grid.Col>
            <Grid.Col span={{ base: 12, sm: 6 }}>
              <Button.Group aria-label="Draft actions">
                <Button onClick={draft.modal.open}>Preview</Button>
                <People />
              </Button.Group>
            </Grid.Col>
          </Grid>
          {draft.saved && (
            <Notification role="status" withCloseButton={false}>
              Draft kept in this preview only.
            </Notification>
          )}
        </Stack>
      </Paper>
      <Modal
        opened={draft.preview}
        onClose={draft.modal.close}
        title="Draft preview"
        closeButtonProps={{ "aria-label": "Close draft preview" }}
      >
        <Stack>
          <Breadcrumbs>
            <Anchor component="button" className={styles.back} onClick={draft.modal.close}>
              Handoff
            </Anchor>
            <Text aria-current="page">Preview</Text>
          </Breadcrumbs>
          <SegmentedControl
            aria-label="Preview detail"
            data={["Brief", "Full"]}
            value={draft.format}
            onChange={draft.setFormat}
            classNames={{ label: styles.segment }}
          />
          {!draft.selected.length && <Text>Select sections in Draft to include them here.</Text>}
          {draft.selected.map(({ id, title, detail }) => (
            <div key={id}>
              <Text fw={600}>{title}</Text>
              {draft.format === "Full" && <Text>{detail}</Text>}
            </div>
          ))}
          <Group>
            <Button onClick={draft.keep} disabled={draft.locked || !draft.selected.length}>
              Keep draft
            </Button>
            <Button color="red" onClick={draft.clear} disabled={draft.locked || !draft.selected.length}>
              Clear selection
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Container>
  );
}
