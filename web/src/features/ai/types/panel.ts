import type { AiConnection, AiContext, AiPreset, AiSettingsView } from "../../../../../shared/ai";

export type AiAction =
  | { type: "add-connection" }
  | { type: "connection"; connection: AiConnection }
  | { type: "add-preset" }
  | { type: "preset"; preset: AiPreset }
  | { type: "delete"; kind: "connection" | "preset"; id: string; revision: number; view: AiSettingsView };

export type AiBindingTarget = {
  context: AiContext;
  busyStage: string | null;
};
