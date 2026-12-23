import { Badge, Button, Group, Text } from "@mantine/core";
import { IconPencil, IconPlayerPause, IconPlayerPlay, IconPlus, IconTrash } from "@tabler/icons-react";
import type { AiConnection, AiSettingsView } from "../../../../shared/ai";
import { Section } from "../settings/Section";
import styles from "./AiSettings.module.css";
import { connectionDisplayName, connectionMeta } from "./editorOptions";

export function AiConnectionList({
  view,
  writable,
  busy,
  onAdd,
  onEdit,
  onToggleEnabled,
  onDelete,
}: {
  view: AiSettingsView;
  writable: boolean;
  busy: boolean;
  onAdd: () => void;
  onEdit: (connection: AiConnection) => void;
  onToggleEnabled: (connection: AiConnection) => void;
  onDelete: (connection: AiConnection) => void;
}) {
  const live = view.connections.filter((c) => !c.deleted);
  return (
    <Section
      title="Saved connections"
      description="Store provider API keys here. Keys are write-only and encrypted at rest."
      action={
        writable && (
          <Button variant="light" leftSection={<IconPlus size={16} aria-hidden />} disabled={busy} onClick={onAdd}>
            Add connection
          </Button>
        )
      }
    >
      {!live.length ? (
        <Text size="sm" c="dimmed">
          {writable ? "No connections yet. Add a provider API key to start building presets." : "No connections saved."}
        </Text>
      ) : (
        <div className={styles.list}>
          {live.map((c) => {
            const displayName = connectionDisplayName(c, view.connections);
            const statusColor = !c.key_set ? "warning" : c.enabled ? "success" : "neutral";
            const statusLabel = !c.key_set ? "No key" : c.enabled ? "Enabled" : "Disabled";
            return (
              <div key={c.id} className={styles.item}>
                <div className={styles.itemHeader}>
                  <Text fw={600} size="sm" className={styles.itemTitle}>
                    {displayName}
                  </Text>
                  <Badge color={statusColor} variant="light">
                    {statusLabel}
                  </Badge>
                </div>
                <Text className={styles.meta}>{connectionMeta(c)}</Text>
                <Group gap="xs">
                  {writable && (
                    <Button
                      type="button"
                      variant="default"
                      leftSection={<IconPencil size={15} aria-hidden />}
                      aria-label={`Edit connection: ${displayName}`}
                      disabled={busy}
                      onClick={() => onEdit(c)}
                    >
                      Edit
                    </Button>
                  )}
                  {(writable || c.enabled) && (
                    <Button
                      type="button"
                      variant="default"
                      leftSection={
                        c.enabled ? <IconPlayerPause size={15} aria-hidden /> : <IconPlayerPlay size={15} aria-hidden />
                      }
                      aria-label={
                        c.enabled ? `Disable connection: ${displayName}` : `Enable connection: ${displayName}`
                      }
                      disabled={busy}
                      onClick={() => onToggleEnabled(c)}
                    >
                      {c.enabled ? "Disable" : "Enable"}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="subtle"
                    color="danger"
                    leftSection={<IconTrash size={15} aria-hidden />}
                    aria-label={`Delete connection: ${displayName}`}
                    disabled={busy}
                    onClick={() => onDelete(c)}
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
