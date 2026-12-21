/** Public hosted-AI settings contract. A saved configuration is never an inference grant. */
export const AI_PROTOCOLS = {
  gemini: ["generate_content", "chat_completions"],
  xai: ["responses"],
  cloudflare: ["chat_completions"],
  opencode_console: ["chat_completions"],
  deepseek: ["chat_completions"],
} as const;
export type AiProvider = keyof typeof AI_PROTOCOLS;
export type AiProtocol = (typeof AI_PROTOCOLS)[AiProvider][number];
export type AiModelOption = { provider: AiProvider; protocol: AiProtocol; model: string };

export const AI_STAGES = ["transcript_extraction", "task_note_extraction", "evidence_review"] as const;
export const AI_CONTEXTS = ["interactive", "morning", "mcp"] as const;
export type AiStage = (typeof AI_STAGES)[number];
export type AiContext = (typeof AI_CONTEXTS)[number];

export type AiConnectionDraft = AiModelOption & {
  name: string;
  account_id: string | null;
  enabled: boolean;
  /** Write-only. Required on create and on a change of provider/account. Omit to retain on edit. */
  key?: string;
};
export type AiConnection = Omit<AiConnectionDraft, "key"> & {
  id: string;
  revision: number;
  credential_revision: number;
  authorization_generation: number;
  key_set: boolean;
  deleted: boolean;
};
export type AiPresetDraft = { name: string; connection_ids: string[] };
export type AiPreset = AiPresetDraft & {
  id: string;
  revision: number;
  deleted: boolean;
  /** At least one configured enabled route, NOT authority to send or spend. */
  selectable: boolean;
};
export type AiBinding = { context: AiContext; stage: AiStage; preset_id: string | null; revision: number };
export type AiBindingChange = { stage: AiStage; preset_id: string | null; expected_revision: number };
export type AiSettingsView = {
  settings_revision: number;
  connections: AiConnection[];
  presets: AiPreset[];
  bindings: AiBinding[];
};
export type AiWriteReceipt = { id: string; revision: number };
/** The editor must show these impacts before deletion, then submit this snapshot's settings_revision. */
export function aiDeletionImpact(view: AiSettingsView, kind: "connection" | "preset", id: string) {
  const presets = view.presets.filter(p => !p.deleted && (kind === "preset" ? p.id === id : p.connection_ids.includes(id)));
  const ids = new Set(presets.map(p => p.id));
  return { settings_revision: view.settings_revision, presets, bindings: view.bindings.filter(b => b.preset_id !== null && ids.has(b.preset_id)) };
}
