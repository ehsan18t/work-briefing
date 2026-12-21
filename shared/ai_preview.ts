import type { AiModelOption } from "./ai.ts";

export const TRANSCRIPT_STAGE = "transcript_extraction" as const;
export const TRANSCRIPT_RECIPE = "transcript.extract.legacy-yaml:v1" as const;
export const DATA_CLASSES = [
  "transcripts", "identity", "project_vocabulary", "mail", "chat", "calendar", "notes", "history",
] as const;
export type PreviewClass = (typeof DATA_CLASSES)[number];
/** Conservative disclosure of the recipe's possible fields, not raw values. */
export const TRANSCRIPT_FIELDS = [
  "transcript text",
  "file ID, meeting title and date",
  "profile name, email and aliases",
  "project names, shorthand and keywords",
] as const;

export type PreviewTarget = {
  stage: typeof TRANSCRIPT_STAGE;
  source_id: string;
  preset_override_id?: string;
};
export type PreviewCandidate = AiModelOption & {
  connection_id: string;
  name: string;
  position: number;
  account_pool_label: string | null;
  upstream_label: string | null;
  billing: "unknown" | "known_nonbillable" | "paid";
  terms: "verified" | "blocked" | "unknown";
  status: "eligible" | "disabled" | "unsupported" | "unverified_pool" | "unknown_billing" |
    "paid_not_allowed" | "terms_not_verified" | "scope_not_approved";
  possible_data_classes: PreviewClass[];
};
export type Preview = {
  stage: typeof TRANSCRIPT_STAGE;
  context: "interactive";
  source_id: string;
  source_label: string;
  source_revision: string;
  preset_id: string | null;
  preset_name: string | null;
  preset_revision: number | null;
  required_data_classes: PreviewClass[];
  possible_fields: typeof TRANSCRIPT_FIELDS;
  candidates: PreviewCandidate[];
  capability: "ready_to_confirm" | "runtime_off" | "runner_update" | "no_preset" | "no_eligible_routes";
  preview_id: string | null;
  expires_ms: number | null;
};
export type ConsentConfirmation = {
  preview_id: string;
  confirm: true;
  paid: false;
  approved_connection_ids: string[];
  approved_data_classes: PreviewClass[];
};
export type ConsentReceipt = { consent_id: string; expires_ms: number };
