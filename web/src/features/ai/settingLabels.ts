import type { AiContext, AiPreset, AiStage } from "../../../../shared/ai";

export const stageLabels: Record<AiStage, string> = {
  transcript_extraction: "Transcript extraction",
  task_note_extraction: "Task and note extraction",
  evidence_review: "Evidence review",
};

export const stageDescriptions: Record<AiStage, string> = {
  transcript_extraction: "Summaries, decisions, and action items from meeting transcripts.",
  task_note_extraction: "Tasks and follow-ups extracted from Gmail and Google Chat.",
  evidence_review: "Reviews open asks and commitments across synced sources.",
};

export const contextLabels: Record<AiContext, string> = {
  interactive: "Interactive runs",
  morning: "Morning schedule",
  mcp: "MCP",
};

export const contextShortLabels: Record<AiContext, string> = {
  interactive: "Interactive",
  morning: "Morning",
  mcp: "MCP",
};

export function presetName(id: string | null, presets: readonly AiPreset[]) {
  if (id === null) return "Unassigned";
  const p = presets.find((x) => x.id === id);
  if (!p) return "Unavailable preset";
  const name = presets.some((x) => x.id !== p.id && x.name === p.name) ? `${p.name} · ${p.id}` : p.name;
  return p.deleted ? `${name} (deleted)` : !p.selectable ? `${name} (draft)` : name;
}
