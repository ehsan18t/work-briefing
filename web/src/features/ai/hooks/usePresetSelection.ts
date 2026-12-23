import { useState } from "react";
import {
  AI_CONTEXTS,
  AI_STAGES,
  type AiBindingChange,
  type AiContext,
  type AiSettingsView,
  type AiStage,
} from "../../../../../shared/ai";

const CLEAR = "__clear__";

function isContext(value: string): value is AiContext {
  return AI_CONTEXTS.some((c) => c === value);
}

export function usePresetSelection(
  view: AiSettingsView,
  onSave: (context: AiContext, changes: AiBindingChange[], message: string) => void,
) {
  const [context, setContextState] = useState<AiContext>("interactive");
  const [bulkValue, setBulkValue] = useState("");

  function setContext(next: string) {
    if (!isContext(next)) return;
    setContextState(next);
    setBulkValue("");
  }

  function currentPresetId(ctx: AiContext, stage: AiStage): string | null {
    return view.bindings.find((b) => b.context === ctx && b.stage === stage)?.preset_id ?? null;
  }

  function assignedCount(ctx: AiContext): number {
    return AI_STAGES.filter((stage) => currentPresetId(ctx, stage) !== null).length;
  }

  function changeStage(stage: AiStage, nextValue: string) {
    const presetId = nextValue === "" ? null : nextValue;
    const expected = view.bindings.find((b) => b.context === context && b.stage === stage)?.revision ?? 0;
    onSave(
      context,
      [{ stage, preset_id: presetId, expected_revision: expected }],
      presetId ? "Preset assigned." : "Assignment cleared.",
    );
  }

  function applyBulk() {
    if (!bulkValue) return;
    const presetId = bulkValue === CLEAR ? null : bulkValue;
    const changes: AiBindingChange[] = AI_STAGES.map((stage) => ({
      stage,
      preset_id: presetId,
      expected_revision: view.bindings.find((b) => b.context === context && b.stage === stage)?.revision ?? 0,
    }));
    setBulkValue("");
    onSave(context, changes, presetId ? "Preset applied to all three tasks." : "All three assignments cleared.");
  }

  return {
    context,
    setContext,
    bulkValue,
    setBulkValue,
    clearSentinel: CLEAR,
    currentPresetId,
    assignedCount,
    changeStage,
    applyBulk,
  };
}
