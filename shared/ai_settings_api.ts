// Browser-readable settings only; runtime is deliberately unavailable in this release slice.
import type { AiModelOption, AiSettingsView } from "./ai.ts";
export interface AiSettingsResponse {
  capabilities: { key_write: boolean; runtime: false };
  catalog: readonly AiModelOption[];
  settings: AiSettingsView;
}
