import { Button, NativeSelect, Stack, Text } from "@mantine/core";
import {
  AI_STAGES,
  type AiBindingChange,
  type AiContext,
  type AiSettingsView,
  type AiStage,
} from "../../../../shared/ai";
import { useAssignmentChoice } from "./hooks/useAiEdits";
import { contextLabels, presetName, stageLabels } from "./settingLabels";
export function AiAssignment({
  context,
  stage,
  view,
  save,
  busy,
}: {
  context: AiContext;
  stage: AiStage | "all";
  view: AiSettingsView;
  busy: boolean;
  save: (changes: AiBindingChange[]) => void;
}) {
  const { value, setValue } = useAssignmentChoice();
  const stages = stage === "all" ? AI_STAGES : [stage];
  return (
    <Stack>
      <Text>
        {contextLabels[context]} · {stage === "all" ? "All three tasks" : stageLabels[stage]}
      </Text>
      <NativeSelect label="Preset assignment" value={value} onChange={(event) => setValue(event.currentTarget.value)}>
        <option value="">Choose an action</option>
        <option value="clear">Clear assignment</option>
        {view.presets
          .filter((p) => p.selectable && !p.deleted)
          .map((p) => (
            <option key={p.id} value={p.id}>
              {presetName(p.id, view.presets)}
            </option>
          ))}
      </NativeSelect>
      <Button
        disabled={!value}
        loading={busy}
        onClick={() => {
          if (value)
            save(
              stages.map((s) => ({
                stage: s,
                preset_id: value === "clear" ? null : value,
                expected_revision: view.bindings.find((b) => b.context === context && b.stage === s)?.revision ?? 0,
              })),
            );
        }}
      >
        {stage === "all" ? "Apply to all three tasks" : "Save assignment"}
      </Button>
    </Stack>
  );
}
