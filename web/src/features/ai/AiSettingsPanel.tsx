import { Alert, Anchor, Stack, Text } from "@mantine/core";
import { type AiModelOption, type AiSettingsView, aiDeletionImpact } from "../../../../shared/ai";
import { api } from "../../api";
import { ConfirmDialog } from "../../design-system/composites/dialogs/ConfirmDialog";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { Section } from "../settings/Section";
import { AiConnectionList } from "./AiConnectionList";
import { AiEditConnection } from "./AiEditConnection";
import { AiEditPreset } from "./AiEditPreset";
import { AiPresetList } from "./AiPresetList";
import { AiPresetSelection } from "./AiPresetSelection";
import { ConnectionEditor } from "./ConnectionEditor";
import { useAiPanel } from "./hooks/useAiPanel";
import { PresetEditor } from "./PresetEditor";
import { contextLabels, presetName, stageLabels } from "./settingLabels";
import { TranscriptRunEntry } from "./TranscriptRunEntry";

export function AiSettingsPanel({
  owner,
  view,
  catalog,
  writable,
}: {
  owner: string;
  view: AiSettingsView;
  catalog: readonly AiModelOption[];
  writable: boolean;
}) {
  const p = useAiPanel(owner);
  const action = p.action;
  const hasSavedConnections = view.connections.some((c) => !c.deleted);
  const impact = action?.type === "delete" ? aiDeletionImpact(action.view, action.kind, action.id) : null;
  const run = (send: () => Promise<unknown>, message: string) => {
    void p.write(send, message).catch(() => {});
  };

  return (
    <Stack gap="xl">
      <Section
        title="AI connections and presets"
        description="Saving connections or presets never contacts a provider or spends quota until you explicitly run a task."
      >
        <TranscriptRunEntry owner={owner} />
        {!writable && (
          <Alert
            title={hasSavedConnections ? "Credential storage is unavailable" : "Set up credential storage"}
            color="accent"
          >
            {hasSavedConnections
              ? "Restore the original PROVIDER_CREDENTIALS_ENCRYPTION_KEY Worker secret to add, edit or enable connections. Existing connections can still be disabled or deleted."
              : "The instance owner needs to configure the PROVIDER_CREDENTIALS_ENCRYPTION_KEY Worker secret before you can save provider keys. It encrypts stored credentials and is not a provider key."}{" "}
            You can manage presets without the key. See the{" "}
            <Anchor
              href="https://github.com/ehsan18t/work-briefing/blob/main/docs/CREDENTIALS_SETUP.md#ai-connections-and-presets-configuration-only"
              target="_blank"
              rel="noreferrer"
            >
              AI connections setup guide
            </Anchor>
          </Alert>
        )}
        <Text role="status" className="tw:sr-only">
          {p.notice}
        </Text>
      </Section>

      <AiConnectionList
        view={view}
        writable={writable}
        busy={p.busy}
        onAdd={() => p.select({ type: "add-connection" })}
        onEdit={(connection) => p.select({ type: "connection", connection })}
        onToggleEnabled={(c) =>
          run(
            () => api.setAiConnectionEnabled(c.id, c.revision, !c.enabled),
            c.enabled ? `${c.name} disabled.` : `${c.name} enabled.`,
          )
        }
        onDelete={(c) => p.remove("connection", c.id, c.revision, view)}
      />

      <AiPresetList
        view={view}
        busy={p.busy}
        onAdd={() => p.select({ type: "add-preset" })}
        onEdit={(preset) => p.select({ type: "preset", preset })}
        onDelete={(preset) => p.remove("preset", preset.id, preset.revision, view)}
      />

      <AiPresetSelection
        view={view}
        busy={p.busy}
        onSave={(context, changes, message) => run(() => api.setAiBindings(context, changes), message)}
      />

      {writable && action?.type === "add-connection" && (
        <ResponsiveDialog opened title="Add AI connection" onClose={p.close}>
          <ConnectionEditor
            catalog={catalog}
            onCancel={p.close}
            onSave={(draft) => p.write(() => api.createAiConnection(draft), "Connection saved.")}
          />
        </ResponsiveDialog>
      )}

      {writable && action?.type === "connection" && (
        <ResponsiveDialog opened title="Edit connection" onClose={p.close}>
          <AiEditConnection
            connection={action.connection}
            catalog={catalog}
            busy={p.busy}
            onCancel={p.close}
            save={(draft) =>
              run(
                () => api.editAiConnection(action.connection.id, action.connection.revision, draft),
                "Connection updated.",
              )
            }
          />
        </ResponsiveDialog>
      )}

      {action?.type === "add-preset" && (
        <ResponsiveDialog opened title="New AI preset" onClose={p.close}>
          <PresetEditor
            connections={view.connections}
            onCancel={p.close}
            onSave={(draft) => p.write(() => api.createAiPreset(draft), "Preset saved.")}
          />
        </ResponsiveDialog>
      )}

      {action?.type === "preset" && (
        <ResponsiveDialog opened title="Edit preset" onClose={p.close}>
          <AiEditPreset
            preset={action.preset}
            connections={view.connections}
            busy={p.busy}
            onCancel={p.close}
            save={(draft) =>
              run(() => api.editAiPreset(action.preset.id, action.preset.revision, draft), "Preset updated.")
            }
          />
        </ResponsiveDialog>
      )}

      {action?.type === "delete" && impact && (
        <ConfirmDialog
          opened
          title={`Delete ${action.kind}?`}
          onClose={p.close}
          confirmLabel={`Delete ${action.kind}`}
          onConfirm={() =>
            run(
              () =>
                api.deleteAiSetting(
                  action.kind === "connection" ? "connections" : "presets",
                  action.id,
                  action.revision,
                  impact.settings_revision,
                ),
              action.kind === "connection" ? "Connection deleted." : "Preset deleted.",
            )
          }
        >
          <Text>
            {action.kind === "connection"
              ? action.view.connections.find((c) => c.id === action.id)?.name
              : presetName(action.id, action.view.presets)}{" "}
            will be deleted. No substitute is selected automatically.
          </Text>
          <Text size="sm" c="dimmed">
            Affected presets: {impact.presets.map((x) => presetName(x.id, action.view.presets)).join("; ") || "None"}.
          </Text>
          <Text size="sm" c="dimmed">
            Affected assignments:{" "}
            {impact.bindings.map((b) => `${contextLabels[b.context]}: ${stageLabels[b.stage]}`).join("; ") || "None"}.
          </Text>
        </ConfirmDialog>
      )}
    </Stack>
  );
}
