import type { AiConnection, AiContext, AiPreset, AiSettingsView, AiStage } from "../../../../../shared/ai";

export type AiAction =
  | { type: "connection"; connection: AiConnection }
  | { type: "preset"; preset: AiPreset }
  | { type: "binding"; context: AiContext; stage: AiStage | "all"; view: AiSettingsView }
  | { type: "delete"; kind: "connection" | "preset"; id: string; revision: number; view: AiSettingsView };
