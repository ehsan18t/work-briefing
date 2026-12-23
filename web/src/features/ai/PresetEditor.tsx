import { ActionIcon, Badge, Button, Group, Stack, Text, TextInput } from "@mantine/core";
import { IconArrowDown, IconArrowUp, IconPlus, IconX } from "@tabler/icons-react";
import styles from "./AiSettings.module.css";
import { connectionDisplayName, connectionMeta, connectionTitle } from "./editorOptions";
import { usePresetEditor } from "./hooks/usePresetEditor";
import type { PresetEditorProps } from "./types/editors";

/** Standalone form to create a preset, not an activation control. */
export function PresetEditor(props: PresetEditorProps) {
  const e = usePresetEditor(props);
  return (
    <form aria-label="New AI preset" onSubmit={e.submit}>
      <Stack gap="md">
        <TextInput
          required
          maxLength={80}
          label="Preset name"
          placeholder="e.g. Daily briefing"
          disabled={e.save.pending}
          value={e.name}
          onChange={(event) => e.setName(event.currentTarget.value)}
        />
        <Stack gap="xs">
          <Group justify="space-between">
            <Text size="sm" fw={600}>
              Fallback order
            </Text>
            <Text size="xs" c="dimmed">
              Tried from #1 downward
            </Text>
          </Group>
          {e.order.length ? (
            <ol aria-label="Fallback order" className={styles.orderList}>
              {e.order.map((id, i) => {
                const c = e.saved.find((item) => item.id === id);
                const label = c ? connectionTitle(c, e.saved) : "Unavailable connection";
                const displayName = c ? connectionDisplayName(c, e.saved) : "Unavailable connection";
                return (
                  <li key={id} className={styles.orderRow}>
                    <span className={styles.stepNum} aria-hidden>
                      {i + 1}
                    </span>
                    <div className={styles.orderInfo}>
                      <Group gap="xs">
                        <Text size="sm" fw={500} className={styles.itemTitle}>
                          {displayName}
                        </Text>
                        {c && !c.enabled && (
                          <Badge color="neutral" variant="light">
                            Disabled
                          </Badge>
                        )}
                      </Group>
                      {c && <Text className={styles.meta}>{connectionMeta(c)}</Text>}
                    </div>
                    <Group gap={4} wrap="nowrap">
                      <ActionIcon
                        type="button"
                        variant="default"
                        aria-label={`Move ${label} earlier`}
                        disabled={e.save.pending || i === 0}
                        onClick={() => e.move(id, -1)}
                      >
                        <IconArrowUp size={15} aria-hidden />
                      </ActionIcon>
                      <ActionIcon
                        type="button"
                        variant="default"
                        aria-label={`Move ${label} later`}
                        disabled={e.save.pending || i === e.order.length - 1}
                        onClick={() => e.move(id, 1)}
                      >
                        <IconArrowDown size={15} aria-hidden />
                      </ActionIcon>
                      <ActionIcon
                        type="button"
                        variant="subtle"
                        color="danger"
                        aria-label={`Remove ${label} from preset`}
                        disabled={e.save.pending}
                        onClick={() => e.remove(id)}
                      >
                        <IconX size={15} aria-hidden />
                      </ActionIcon>
                    </Group>
                  </li>
                );
              })}
            </ol>
          ) : (
            <Text size="sm" c="dimmed">
              No connections selected yet. Pick one or more below, or save as a draft.
            </Text>
          )}
          {e.order.length === 32 && (
            <Text size="xs" c="dimmed">
              Maximum of 32 connections reached.
            </Text>
          )}
          {e.order.length > 0 && e.readyRoutes === 0 && (
            <Text size="xs" c="dimmed">
              Draft preset — include at least one enabled connection to assign it to tasks.
            </Text>
          )}
        </Stack>
        <Stack gap="xs">
          <Text size="sm" fw={600}>
            Add connections
          </Text>
          {e.available.length ? (
            <div className={styles.pickerList}>
              {e.available.map((c) => {
                const displayName = connectionDisplayName(c, e.saved);
                const label = connectionTitle(c, e.saved);
                return (
                  <div key={c.id} className={styles.pickerRow}>
                    <div className={styles.orderInfo}>
                      <Group gap="xs">
                        <Text size="sm" fw={500} className={styles.itemTitle}>
                          {displayName}
                        </Text>
                        {!c.enabled && (
                          <Badge color="neutral" variant="light">
                            Disabled
                          </Badge>
                        )}
                      </Group>
                      <Text className={styles.meta}>{connectionMeta(c)}</Text>
                    </div>
                    <Button
                      type="button"
                      variant="light"
                      leftSection={<IconPlus size={15} aria-hidden />}
                      aria-label={`Add ${label} to preset`}
                      disabled={e.save.pending || e.order.length >= 32}
                      onClick={() => e.add(c.id)}
                    >
                      Add
                    </Button>
                  </div>
                );
              })}
            </div>
          ) : (
            <Text size="sm" c="dimmed">
              {e.saved.length
                ? "All saved connections are already in this preset."
                : "No saved connections yet. You can still save a draft preset and add connections later."}
            </Text>
          )}
        </Stack>
        {e.missing && (
          <Text size="sm" c="danger">
            Remove unavailable connections before saving.
          </Text>
        )}
        {e.save.error && (
          <Text role="alert" size="sm" c="danger">
            {e.save.error}
          </Text>
        )}
        <Text role="status" className="tw:sr-only">
          {e.save.notice || e.announcement}
        </Text>
        <Group justify="flex-end" gap="xs">
          {props.onCancel && (
            <Button type="button" variant="default" disabled={e.save.pending} onClick={props.onCancel}>
              Cancel
            </Button>
          )}
          <Button type="submit" loading={e.save.pending}>
            Save preset
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
