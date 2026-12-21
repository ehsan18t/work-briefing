/** Authenticated, read-only display projections, never permission to launch a job. */
export interface HostedRunnerStatus {
  v: 1;
  stage: "transcript_extraction";
  runtime: "off" | "paused" | "ready";
  reason: "runtime_off" | "runner_update" | "unverified" | "ready";
  enrolled: boolean;
  transcript_verification?: boolean;
  repository: string | null;
  release_tag: string | null;
  release_sha: string | null;
}
export interface HostedTranscriptCatalog {
  sources: { id: string; label: string }[];
  presets: { id: string; name: string }[];
  bound_preset_id: string | null;
}
export interface HostedRunView {
  id: string;
  stage: "transcript_extraction";
  state: "pending" | "running" | "held" | "blocked" | "complete" | "cancelled";
}
export interface HostedRunLookupResult {
  run: HostedRunView | null;
}
export interface HostedPendingStartLookupResult {
  pending_start_id: string | null;
}
export type HostedPendingStartCancelResult =
  | { cleared: true; run: null }
  | { cleared: false; run: HostedRunView };
export interface HostedStartReceipt {
  run: HostedRunView;
  created: boolean;
}
