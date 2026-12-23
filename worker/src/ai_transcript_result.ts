// Owner read only. Neither the runner nor another application surface receives these fields.
// An after-the-fact read needs no live Google/provider access and MUST NOT reclaim a slot.
import type { HostedTranscriptResult } from "../../shared/ai_transcript_result.ts";
import { installSnapshot } from "./ai_hosted_runs.ts";
import { type Owner, uuid } from "./ai_runtime.ts";
import { sourceMatches, type VerifiedTranscriptEffect } from "./ai_transcript_receipts.ts";
import { validateHostedTranscript } from "./ai_transcript_validate.ts";
import { sha256 } from "./crypto.ts";
import type { Db } from "./db.ts";

const terminal = `SELECT i.run_id,ap.attempt_id,t.source_id,t.source_revision,v.title_sha,v.body_sha
 FROM ai_hosted_intents i JOIN ai_runtime_workspaces w ON
 (w.owner_id,w.workspace_id,w.authorization_generation,w.enabled)=(i.owner_id,i.workspace_id,i.authorization_generation,1)
 JOIN ai_hosted_apply_permits ap ON (ap.run_id,ap.state)=(i.run_id,'proved')
 JOIN ai_runtime_attempts a ON (a.attempt_id,a.run_id,a.workspace_id,a.stage,a.status)
 =(ap.attempt_id,i.run_id,i.workspace_id,'transcript_extraction','checkpointed')
 JOIN ai_hosted_transcript_attempts t ON (t.attempt_id,t.source_id,t.source_revision,t.metadata_revision,t.render_digest)
 =(a.attempt_id,i.source_id,i.source_revision,i.metadata_revision,i.render_digest)
 JOIN ai_verified_transcripts v ON (v.owner_id,v.workspace_id,v.source_id,v.source_revision,v.workspace_generation,v.head_generation,v.body_sha)
 =(i.owner_id,i.workspace_id,i.source_id,i.source_revision,i.authorization_generation,i.authority_generation,ap.source_body_sha)
 JOIN ai_transcript_owner_heads o ON (o.owner_id,o.workspace_id,o.workspace_generation,o.epoch)=(v.owner_id,v.workspace_id,v.workspace_generation,v.epoch)
 JOIN ai_preview_authority_heads h ON (h.owner_id,h.workspace_id,h.source_id,h.generation)=(v.owner_id,v.workspace_id,v.source_id,v.head_generation)
 WHERE (i.owner_id,i.workspace_id)=(?,?) AND i.state='done' AND i.lease_hash IS NULL
 AND i.install_snapshot=(${installSnapshot("i.workspace_id")}) AND t.release_digest=? AND i.install_snapshot->>'$[0]'=?
 AND NOT EXISTS(SELECT 1 FROM ai_runtime_work_holds h JOIN ai_runtime_attempts x USING(attempt_id) WHERE (x.workspace_id,x.run_id)=(i.workspace_id,i.run_id))
 AND NOT EXISTS(SELECT 1 FROM ai_runtime_source_holds h JOIN ai_runtime_attempts x USING(attempt_id) WHERE (x.workspace_id,x.run_id)=(i.workspace_id,i.run_id))`;

export async function readTranscriptResult(
  control: Db,
  ws: Db,
  p: Owner,
  requested: string | null,
  release: string,
  generation: number,
  signed: (w: string, id: string) => Promise<VerifiedTranscriptEffect | null>,
): Promise<HostedTranscriptResult | null> {
  // Select the newest completed RUN first. Never silently substitute an older verified result
  // if the newest result is no longer available.
  const id =
    requested ??
    (
      await control.one(
        "SELECT run_id FROM ai_hosted_intents WHERE (owner_id,workspace_id)=(?,?) AND state='done' ORDER BY rowid DESC LIMIT 1",
        [p.ownerId, p.workspaceId],
      )
    )?.run_id;
  if (!uuid(id)) return null;
  const proof = () => control.one(`${terminal} AND i.run_id=?`, [p.ownerId, p.workspaceId, release, generation, id]);
  const head = await proof();
  if (typeof head?.attempt_id !== "string") return null;
  const verified = await signed(p.workspaceId, head.attempt_id);
  const a = verified?.accepted;
  if (
    !a ||
    !verified ||
    a.ownerId !== p.ownerId ||
    a.workspaceId !== p.workspaceId ||
    a.runId !== id ||
    a.attemptId !== head.attempt_id ||
    a.sourceId !== head.source_id ||
    a.sourceRevision !== head.source_revision ||
    a.releaseDigest !== release
  )
    return null;
  const snapshot = await ws.one(
    `SELECT t.title,t.raw_markdown,t.modified_time,s.version,s.data_json FROM transcripts t JOIN settings s ON s.id=1
 JOIN ai_hosted_workspace_enrollment e ON e.singleton=1 AND (e.owner_id,e.workspace_id)=(?,?)
 WHERE (t.file_id,t.modified_time)=(?,?) AND typeof(t.title)='text' AND length(CAST(t.title AS BLOB)) BETWEEN 1 AND 2048
 AND typeof(t.raw_markdown)='text' AND length(CAST(t.raw_markdown AS BLOB))=?
 AND typeof(s.data_json)='text' AND length(CAST(s.data_json AS BLOB)) BETWEEN 1 AND 524288`,
    [p.ownerId, p.workspaceId, a.sourceId, a.sourceRevision, a.partBytes],
  );
  const source = snapshot ? await sourceMatches(a, snapshot) : null;
  if (!source || (await sha256(source.title)) !== head.title_sha || (await sha256(source.body)) !== head.body_sha)
    return null;
  const normalized = await validateHostedTranscript({
    sourceId: a.sourceId,
    body: source.body,
    reply: verified.normalized,
  });
  if (!normalized || normalized !== verified.normalized) return null;
  const final = await proof();
  if (
    !final ||
    final.attempt_id !== head.attempt_id ||
    final.title_sha !== head.title_sha ||
    final.body_sha !== head.body_sha
  )
    return null;
  // Only the validator's canonical result can reach this point. Do not expose any
  // envelope/receipt, raw reply/source, database identities, budget, or provider fields.
  const { summary, decisions, my_action_items, waiting_on_others, open_questions } = JSON.parse(
    normalized,
  ) as HostedTranscriptResult;
  return {
    run_id: id,
    source_title: source.title,
    source_revision: a.sourceRevision,
    summary,
    decisions,
    my_action_items,
    waiting_on_others,
    open_questions,
  };
}
