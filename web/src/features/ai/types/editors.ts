import type { AiConnection, AiConnectionDraft, AiModelOption, AiPresetDraft } from "../../../../../shared/ai";

export type ConnectionEditorProps = {
  catalog: readonly AiModelOption[];
  /** Write only to the owner's settings. Never log, cache, or echo this payload. */
  onSave: (draft: AiConnectionDraft & { key: string }) => Promise<void>;
  onCancel?: () => void;
};

export type PresetEditorProps = {
  connections: readonly AiConnection[];
  onSave: (draft: AiPresetDraft) => Promise<void>;
  onCancel?: () => void;
};
