import { ActionIcon, Badge, Button, Group, Stack, Text, TextInput } from "@mantine/core";
import { IconArrowDown, IconArrowUp, IconPlus, IconX } from "@tabler/icons-react";
import type { AiConnection, AiPreset, AiPresetDraft } from "../../../../shared/ai";
import styles from "./AiSettings.module.css";
import { connectionDisplayName, connectionMeta, connectionTitle, validLabel } from "./editorOptions";
import { useEditPreset } from "./hooks/useAiEdits";

export function AiEditPreset({
  preset,
  connections,
  save,
  onCancel,
  busy,
}: {
  preset: AiPreset;
  connections: readonly AiConnection[];
  busy: boolean;
  save: (draft: AiPresetDraft) => void;
  onCancel?: () => void;
}) {
  const e = useEditPreset(preset, connections);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (validLabel(e.name)) save({ name: e.name.trim(), connection_ids: e.ids });
      }}
    >
      <Stack gap="md">
        <TextInput
          label="Preset name"
          required
          maxLength={80}
          disabled={busy}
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
          {e.ids.length ? (
            <ol aria-label="Preset order" className={styles.orderList}>
              {e.ids.map((id, i) => {
                const c = connections.find((item) => item.id === id);
                const label = c ? connectionTitle(c, connections) : "Unavailable connection";
                const displayName = c ? connectionDisplayName(c, connections) : "Unavailable connection";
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
                        {c?.deleted && (
                          <Badge color="danger" variant="light">
                            Deleted
                          </Badge>
                        )}
                        {c && !c.deleted && !c.enabled && (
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
                        disabled={busy || i === 0}
                        onClick={() => e.move(id, -1)}
                      >
                        <IconArrowUp size={15} aria-hidden />
                      </ActionIcon>
                      <ActionIcon
                        type="button"
                        variant="default"
                        aria-label={`Move ${label} later`}
                        disabled={busy || i === e.ids.length - 1}
                        onClick={() => e.move(id, 1)}
                      >
                        <IconArrowDown size={15} aria-hidden />
                      </ActionIcon>
                      <ActionIcon
                        type="button"
                        variant="subtle"
                        color="danger"
                        aria-label={`Remove ${label} from preset`}
                        disabled={busy}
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
              No connections in this preset. Add one below or save as a draft.
            </Text>
          )}
          {e.ids.length > 0 && e.readyRoutes === 0 && (
            <Text size="xs" c="dimmed">
              Draft preset — include at least one enabled connection to assign it to tasks.
            </Text>
          )}
        </Stack>
        <Stack gap="xs">
          <Text size="sm" fw={600}>
            Add connections
          </Text>
          {e.options.length ? (
            <div className={styles.pickerList}>
              {e.options.map((c) => {
                const displayName = connectionDisplayName(c, connections);
                const label = connectionTitle(c, connections);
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
                      disabled={busy || e.ids.length >= 32}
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
              All saved connections are already in this preset.
            </Text>
          )}
        </Stack>
        <Group justify="flex-end" gap="xs">
          {onCancel && (
            <Button type="button" variant="default" disabled={busy} onClick={onCancel}>
              Cancel
            </Button>
          )}
          <Button type="submit" loading={busy} disabled={!validLabel(e.name)}>
            Save preset changes
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
