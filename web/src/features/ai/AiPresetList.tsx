import { Badge, Button, Group, Text } from "@mantine/core";
import { IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import type { AiPreset, AiSettingsView } from "../../../../shared/ai";
import { Section } from "../settings/Section";
import styles from "./AiSettings.module.css";
import { connectionDisplayName, connectionMeta } from "./editorOptions";
import { presetName } from "./settingLabels";

export function AiPresetList({
  view,
  busy,
  onAdd,
  onEdit,
  onDelete,
}: {
  view: AiSettingsView;
  busy: boolean;
  onAdd: () => void;
  onEdit: (preset: AiPreset) => void;
  onDelete: (preset: AiPreset) => void;
}) {
  const live = view.presets.filter((x) => !x.deleted);
  return (
    <Section
      title="Saved presets"
      description="Presets group one or more connections in fallback order. If the first provider fails or hits quota, the next one is tried."
      action={
        <Button variant="light" leftSection={<IconPlus size={16} aria-hidden />} disabled={busy} onClick={onAdd}>
          New preset
        </Button>
      }
    >
      {!live.length ? (
        <Text size="sm" c="dimmed">
          No presets yet. Create a preset to define your fallback order, then assign it to tasks below.
        </Text>
      ) : (
        <div className={styles.list}>
          {live.map((x) => {
            const duplicate = view.presets.some((other) => other.id !== x.id && other.name === x.name);
            const heading = duplicate ? `${x.name} · ${x.id.slice(0, 8)}` : x.name;
            const label = presetName(x.id, view.presets);
            return (
              <div key={x.id} className={styles.item}>
                <div className={styles.itemHeader}>
                  <Text fw={600} size="sm" className={styles.itemTitle}>
                    {heading}
                  </Text>
                  <Badge color={x.selectable ? "success" : "warning"} variant="light">
                    {x.selectable ? "Ready" : "Draft"}
                  </Badge>
                </div>
                {!x.selectable && (
                  <Text size="xs" c="dimmed">
                    Add at least one enabled connection to assign this preset.
                  </Text>
                )}
                {x.connection_ids.length ? (
                  <ol className={styles.orderList} aria-label={`${heading} fallback order`}>
                    {x.connection_ids.map((id, i) => {
                      const c = view.connections.find((item) => item.id === id);
                      const routeName = c ? connectionDisplayName(c, view.connections) : "Unavailable connection";
                      return (
                        <li key={id} className={styles.orderRow}>
                          <span className={styles.stepNum} aria-hidden>
                            {i + 1}
                          </span>
                          <div className={styles.orderInfo}>
                            <Group gap="xs">
                              <Text size="sm" fw={500} className={styles.itemTitle}>
                                {routeName}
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
                              {c && !c.deleted && !c.key_set && (
                                <Badge color="warning" variant="light">
                                  No key
                                </Badge>
                              )}
                            </Group>
                            {c && <Text className={styles.meta}>{connectionMeta(c)}</Text>}
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                ) : (
                  <Text size="xs" c="dimmed">
                    No connections in this preset yet.
                  </Text>
                )}
                <Group gap="xs">
                  <Button
                    type="button"
                    variant="default"
                    leftSection={<IconPencil size={15} aria-hidden />}
                    disabled={busy}
                    aria-label={`Edit preset order: ${label}`}
                    onClick={() => onEdit(x)}
                  >
                    Edit
                  </Button>
                  <Button
                    type="button"
                    variant="subtle"
                    color="danger"
                    leftSection={<IconTrash size={15} aria-hidden />}
                    disabled={busy}
                    aria-label={`Delete preset: ${label}`}
                    onClick={() => onDelete(x)}
                  >
                    Delete
                  </Button>
                </Group>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}
