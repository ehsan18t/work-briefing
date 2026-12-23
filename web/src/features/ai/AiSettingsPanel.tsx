import { Alert, Anchor, Button, Group, Stack, Text } from "@mantine/core";
import {
  AI_CONTEXTS,
  AI_STAGES,
  type AiModelOption,
  type AiSettingsView,
  aiDeletionImpact,
} from "../../../../shared/ai";
import { api } from "../../api";
import { ConfirmDialog } from "../../design-system/composites/dialogs/ConfirmDialog";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { Section } from "../settings/Section";
import { AiAssignment } from "./AiAssignment";
import { AiEditConnection } from "./AiEditConnection";
import { AiEditPreset } from "./AiEditPreset";
import { ConnectionEditor } from "./ConnectionEditor";
import { connectionTitle } from "./editorOptions";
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
  const hasSelectablePreset = view.presets.some((preset) => preset.selectable);
  const impact = action?.type === "delete" ? aiDeletionImpact(action.view, action.kind, action.id) : null;
  const run = (send: () => Promise<unknown>) => {
    void p.write(send).catch(() => {});
  };
  const name = (id: string) => {
    const c = view.connections.find((x) => x.id === id);
    return c ? `${connectionTitle(c, view.connections)}${c.deleted ? " (deleted)" : ""}` : "Unavailable connection";
  };
  return (
    <Stack gap="xl">
      <Section title="AI connections and presets">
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
        <Text role="status">{p.notice}</Text>
      </Section>
      <Section title="Saved connections">
        {!hasSavedConnections && <Text>No connections saved.</Text>}
        {view.connections
          .filter((c) => !c.deleted)
          .map((c) => (
            <Stack key={c.id} gap="xs">
              <Text fw={600}>{name(c.id)}</Text>
              <Text size="sm">{c.key_set ? "Credential set" : "No credential set"}</Text>
              <Group gap="xs">
                {writable && (
                  <Button
                    type="button"
                    variant="default"
                    disabled={p.busy}
                    onClick={() => p.select({ type: "connection", connection: c })}
                  >
                    Edit connection
                  </Button>
                )}
                {(writable || c.enabled) && (
                  <Button
                    type="button"
                    variant="default"
                    disabled={p.busy}
                    onClick={() => run(() => api.setAiConnectionEnabled(c.id, c.revision, !c.enabled))}
                  >
                    {c.enabled ? "Disable connection" : "Enable for presets"}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="subtle"
                  color="danger"
                  disabled={p.busy}
                  onClick={() => p.remove("connection", c.id, c.revision, view)}
                >
                  Delete connection
                </Button>
              </Group>
            </Stack>
          ))}
      </Section>
      {writable && (
        <ConnectionEditor catalog={catalog} onSave={(draft) => p.write(() => api.createAiConnection(draft))} />
      )}
      <Section title="Saved presets">
        {!view.presets.some((x) => !x.deleted) && <Text>No presets saved.</Text>}
        {view.presets
          .filter((x) => !x.deleted)
          .map((x) => (
            <Stack key={x.id} gap="xs">
              <Text fw={600}>{presetName(x.id, view.presets)}</Text>
              {x.connection_ids.length ? (
                <ol className="tw:list-decimal tw:ps-6">
                  {x.connection_ids.map((id) => (
                    <li key={id}>{name(id)}</li>
                  ))}
                </ol>
              ) : (
                <Text size="sm">Empty order</Text>
              )}
              <Group gap="xs">
                <Button
                  type="button"
                  variant="default"
                  disabled={p.busy}
                  aria-label={`Edit preset order: ${presetName(x.id, view.presets)}`}
                  onClick={() => p.select({ type: "preset", preset: x })}
                >
                  Edit preset order
                </Button>
                <Button
                  type="button"
                  variant="subtle"
                  color="danger"
                  disabled={p.busy}
                  onClick={() => p.remove("preset", x.id, x.revision, view)}
                >
                  Delete preset
                </Button>
              </Group>
            </Stack>
          ))}
      </Section>
      <PresetEditor connections={view.connections} onSave={(draft) => p.write(() => api.createAiPreset(draft))} />
      {AI_CONTEXTS.map((context) => (
        <Section key={context} title={contextLabels[context]}>
          {AI_STAGES.map((stage) => (
            <Group justify="space-between" key={stage}>
              <Text>
                {stageLabels[stage]}:{" "}
                {presetName(
                  view.bindings.find((b) => b.context === context && b.stage === stage)?.preset_id ?? null,
                  view.presets,
                )}
              </Text>
              {(context !== "interactive" || stage !== "transcript_extraction") && (
                <Text size="xs" c="dimmed">
                  Saved assignment only; not used for AI runs yet.
                </Text>
              )}
              {(hasSelectablePreset ||
                view.bindings.some((b) => b.context === context && b.stage === stage && b.preset_id !== null)) && (
                <Button
                  type="button"
                  variant="default"
                  disabled={p.busy}
                  aria-label={`Set preset for ${contextLabels[context]}: ${stageLabels[stage]}`}
                  onClick={() => p.select({ type: "binding", context, stage, view })}
                >
                  Set preset
                </Button>
              )}
            </Group>
          ))}
          {(hasSelectablePreset || view.bindings.some((b) => b.context === context && b.preset_id !== null)) && (
            <Button
              type="button"
              variant="default"
              disabled={p.busy}
              onClick={() => p.select({ type: "binding", context, stage: "all", view })}
            >
              Use one preset for all three tasks
            </Button>
          )}
        </Section>
      ))}
      {writable && action?.type === "connection" && (
        <ResponsiveDialog opened title="Edit connection" onClose={p.close}>
          <AiEditConnection
            connection={action.connection}
            catalog={catalog}
            busy={p.busy}
            save={(draft) => run(() => api.editAiConnection(action.connection.id, action.connection.revision, draft))}
          />
        </ResponsiveDialog>
      )}
      {action?.type === "preset" && (
        <ResponsiveDialog opened title="Edit preset" onClose={p.close}>
          <AiEditPreset
            preset={action.preset}
            connections={view.connections}
            busy={p.busy}
            save={(draft) => run(() => api.editAiPreset(action.preset.id, action.preset.revision, draft))}
          />
        </ResponsiveDialog>
      )}
      {action?.type === "binding" && (
        <ResponsiveDialog opened title="Choose a preset" onClose={p.close}>
          <AiAssignment
            context={action.context}
            stage={action.stage}
            view={action.view}
            busy={p.busy}
            save={(changes) => run(() => api.setAiBindings(action.context, changes))}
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
            run(() =>
              api.deleteAiSetting(
                action.kind === "connection" ? "connections" : "presets",
                action.id,
                action.revision,
                impact.settings_revision,
              ),
            )
          }
        >
          <Text>
            {action.kind === "connection"
              ? action.view.connections.find((c) => c.id === action.id)?.name
              : presetName(action.id, action.view.presets)}{" "}
            will be deleted. No substitute is selected.
          </Text>
          <Text>
            Affected presets: {impact.presets.map((x) => presetName(x.id, action.view.presets)).join("; ") || "None"}.
          </Text>
          <Text>
            Affected assignments:{" "}
            {impact.bindings.map((b) => `${contextLabels[b.context]}: ${stageLabels[b.stage]}`).join("; ") || "None"}.
          </Text>
        </ConfirmDialog>
      )}
    </Stack>
  );
}
