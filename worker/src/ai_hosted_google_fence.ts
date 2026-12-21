// Only trusted Control metadata, never a job-supplied endpoint, token, or sealed grant.
// Captured before fixed-origin Drive verification and rechecked inside FINAL writer CAS.
export type GoogleSourceFence = Readonly<{
  ticket: string;
  accountId: string;
  driveVersion: string;
  folderId: string;
  grantHash: string;
  scopesHash: string;
  policyStamp: string;
}>;
// SQL identifiers/expressions come from compiled code only. The JSON parameter is the
// exact snapshot from this request's independently verified render/currentness decision.
export function googleSourceGuard(intent: string, check: string) {
  return `EXISTS(SELECT 1 FROM ai_verified_transcripts v
 JOIN ai_transcript_owner_heads o USING(owner_id,workspace_id,epoch)
 JOIN ai_hosted_google_bindings b ON (b.owner_id,b.workspace_id,b.auth_generation,b.install_generation)=
 (v.owner_id,v.workspace_id,v.workspace_generation,${intent}.install_snapshot->>'$[0]')
 WHERE (v.owner_id,v.workspace_id,v.workspace_generation,v.head_generation,v.source_id,v.source_revision)=
 (${intent}.owner_id,${intent}.workspace_id,${intent}.authorization_generation,${intent}.authority_generation,${intent}.source_id,${intent}.source_revision)
 AND (b.ticket,b.account_id,b.grant_sha,b.scopes_sha,v.drive_version,v.folder_id,v.policy_stamp)=
 (${check}->>'$.ticket',${check}->>'$.accountId',${check}->>'$.grantHash',${check}->>'$.scopesHash',${check}->>'$.driveVersion',${check}->>'$.folderId',${check}->>'$.policyStamp'))`;
}
