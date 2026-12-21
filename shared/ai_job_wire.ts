/** Versioned single-transcript job protocol. Never use these untrusted DTOs as a grant. */
export const JOB_PATH = {
  claim: "/api/job/ai/v1/claim",
  execute: "/api/job/ai/v1/execute",
  reconcile: "/api/job/ai/v1/reconcile",
} as const;

export const TRANSCRIPT_RECIPE = "transcript.extract.legacy-yaml:v1";
export type JobBase = { v: 1; request_id: string; workspace_id: string; app_run_id: string };
export type JobRun = Pick<JobBase, "workspace_id" | "app_run_id">;
export type JobPart = {
  source_kind: "transcript";
  source_id: string;
  source_revision: string;
  plan_id: string;
  unit_id: string;
  ordinal: 0;
  start_byte: 0;
  end_byte: number;
};
export type JobWork = { stage: "transcript_extraction"; primary: JobPart; context: [] };
export type JobReceipt = JobRun & { claim_generation: number; attempt_id: string; work: JobWork };
export type JobProof = { recipe: typeof TRANSCRIPT_RECIPE; message_sha256: string; settings_version: number; reply_sha256: string };
export type JobWait = { kind: "pending" | "held" };
/** This proof travels with the durable receipt, including for earlier completed runs. */
export type JobCompleted = { kind: "completed"; receipt: JobReceipt; proof: JobProof };
export type JobAccepted = {
  kind: "accepted";
  receipt: JobReceipt;
  evidence: [{ alias: "s1"; part: JobPart }];
  reply: string;
  proof: JobProof;
};
export type JobClaimed = { kind: "claimed"; claim_generation: number; expires_at_ms: number; lease_token: string };
export type JobExecute = JobWait | JobCompleted | JobAccepted;
