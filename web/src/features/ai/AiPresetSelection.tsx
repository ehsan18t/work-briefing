import { Badge, Button, Group, NativeSelect, SegmentedControl, Stack, Text } from "@mantine/core";
import {
  AI_CONTEXTS,
  AI_STAGES,
  type AiBindingChange,
  type AiContext,
  type AiSettingsView,
} from "../../../../shared/ai";
import { Section } from "../settings/Section";
import styles from "./AiSettings.module.css";
import { usePresetSelection } from "./hooks/usePresetSelection";
import { contextLabels, contextShortLabels, presetName, stageDescriptions, stageLabels } from "./settingLabels";

export function AiPresetSelection({
  view,
  busy,
  onSave,
}: {
  view: AiSettingsView;
  busy: boolean;
  onSave: (context: AiContext, changes: AiBindingChange[], message: string) => void;
}) {
  const s = usePresetSelection(view, onSave);
  const selectable = view.presets.filter((p) => p.selectable && !p.deleted);
  const hasAnyBinding = view.bindings.some((b) => b.preset_id !== null);
  const canAssign = selectable.length > 0 || hasAnyBinding;

  return (
    <Section
      title="Preset selection"
      description="Choose which preset each workflow uses. Interactive transcript extraction uses its assigned preset when you run a transcript."
    >
      {!canAssign ? (
        <Text size="sm" c="dimmed">
          Create a ready preset with at least one enabled connection above, then choose which preset each task uses
          here.
        </Text>
      ) : (
        <Stack gap="md" className={styles.selectionContainer}>
          <SegmentedControl
            fullWidth
            aria-label="Workflow context"
            value={s.context}
            onChange={s.setContext}
            data={AI_CONTEXTS.map((ctx) => {
              const count = s.assignedCount(ctx);
              return {
                value: ctx,
                label: count ? `${contextShortLabels[ctx]} (${count}/3)` : contextShortLabels[ctx],
              };
            })}
          />
          {s.context !== "interactive" && (
            <Text size="xs" c="dimmed">
              {contextLabels[s.context]} assignments are saved for upcoming automated runs and are not triggered yet.
            </Text>
          )}
          <div className={styles.taskList}>
            {AI_STAGES.map((stage) => {
              const currentId = s.currentPresetId(s.context, stage);
              const currentInSelectable = currentId !== null && selectable.some((p) => p.id === currentId);
              const activeInHosted = s.context === "interactive" && stage === "transcript_extraction";
              return (
                <div key={stage} className={styles.taskRow}>
                  <div className={styles.taskInfo}>
                    <Group gap="xs">
                      <Text fw={600} size="sm">
                        {stageLabels[stage]}
                      </Text>
                      {activeInHosted && (
                        <Badge color="accent" variant="light">
                          Active
                        </Badge>
                      )}
                    </Group>
                    <Text size="xs" c="dimmed">
                      {stageDescriptions[stage]}
                    </Text>
                  </div>
                  <NativeSelect
                    aria-label={`Preset for ${contextLabels[s.context]}: ${stageLabels[stage]}`}
                    disabled={busy}
                    value={currentId ?? ""}
                    onChange={(event) => s.changeStage(stage, event.currentTarget.value)}
                  >
                    <option value="">Unassigned</option>
                    {currentId !== null && !currentInSelectable && (
                      <option value={currentId} disabled>
                        {presetName(currentId, view.presets)}
                      </option>
                    )}
                    {selectable.map((p) => (
                      <option key={p.id} value={p.id}>
                        {presetName(p.id, view.presets)}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
              );
            })}
          </div>
          <div className={styles.bulkBar}>
            <NativeSelect
              label={`Apply to all ${contextLabels[s.context].toLowerCase()} tasks`}
              disabled={busy}
              value={s.bulkValue}
              onChange={(event) => s.setBulkValue(event.currentTarget.value)}
            >
              <option value="">Choose a preset…</option>
              <option value={s.clearSentinel}>Clear all assignments</option>
              {selectable.map((p) => (
                <option key={p.id} value={p.id}>
                  {presetName(p.id, view.presets)}
                </option>
              ))}
            </NativeSelect>
            <Button type="button" variant="default" disabled={busy || !s.bulkValue} onClick={s.applyBulk}>
              Apply
            </Button>
          </div>
        </Stack>
      )}
    </Section>
  );
}
