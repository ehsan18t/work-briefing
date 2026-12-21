// Internal source-evidence boundary, NOT an entitlement or a provider/runner API.
// No production defaults. Never call saveOwnerSettings with a JSON blob obtained from
// a runner-writable workspace. Use the owner's authenticated full replacement settings
// request, the account binding from a verified connection, and the same guarded save.

import { inspectHostedTranscript } from "./ai_transcript_render.ts";
import { driveId, type Reader, readDirectTranscript } from "./ai_transcript_source_google.ts";
import { sha256 } from "./crypto.ts";
import type { Db, Row, Stmt } from "./db.ts";
import { validate } from "./settings.ts";

type Principal = { ownerId: string; workspaceId: string };
type Who = Principal & { sourceId: string };
type Material = "transcripts" | "identity" | "project_vocabulary" | "mail" | "chat" | "calendar" | "notes" | "history";
const classes: readonly Material[] = [
  "transcripts",
  "identity",
  "project_vocabulary",
  "mail",
  "chat",
  "calendar",
  "notes",
  "history",
];
const dbNow = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
const enabled =
  "SELECT authorization_generation FROM ai_runtime_workspaces WHERE owner_id=? AND workspace_id=? AND enabled=1";
const ids = (p: Principal) => [p.ownerId, p.workspaceId];
const keyed = (k: Who) => [...ids(k), k.sourceId];
const label = (v: unknown, n = 256): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= n && v.isWellFormed() && v.trim() === v && !/[\p{Cc}]/u.test(v);
const principal = (p: Principal) => !!p && label(p.ownerId) && label(p.workspaceId);
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const deny = (): never => {
  throw Error("Transcript authority unavailable");
};
const expiry = (fromMs: number, external: number) => Math.min(fromMs + 300_000, external);
export type SourcePolicyMaterial = Who & {
  accountSha: string;
  folderId: string;
  driveVersion: string;
  sourceRevision: string;
  bodySha256: string;
  titleSha256: string;
  settingsSha256: string;
  settingsVersion: number;
  epoch: number;
  workspaceGeneration: number;
};
type Ports = {
  // Resolve a tenant-specific workspace via Control, NOT a DB selected by a caller/job.
  workspace(p: Principal): Promise<(Principal & { db: Pick<Db, "all"> }) | null>;
  // Account-bound credentials from the existing app's trusted broker. This adapter ALSO
  // verifies Google's actual /about permissionId against the pinned owner-side account.
  credentials(p: Principal): Promise<(Principal & { accountId: string; token: string }) | null>;
  google: Reader;
  // From Worker policy only. A content-derived guess or client-supplied class is not an
  // attestation. Must attest the full requested exact material, including title/settings,
  // permitted project/scope, effective provider-independent use terms and inherited class
  // evidence. Missing configured evidence denies. Provider/account terms checked elsewhere.
  classify(material: Readonly<SourcePolicyMaterial>): Promise<{
    material: SourcePolicyMaterial;
    stamp: string;
    validUntilMs: number;
    inheritedClasses: readonly Material[];
  } | null>;
};
function validClasses(x: unknown): x is Material[] {
  return (
    Array.isArray(x) &&
    x.length > 0 &&
    x.length <= classes.length &&
    new Set(x).size === x.length &&
    x.includes("transcripts") &&
    x.every((s) => classes.includes(s))
  );
}
function expireHeads(p: Principal): Stmt {
  return {
    sql: "UPDATE ai_preview_authority_heads SET generation=generation+1,valid_until_ms=1 WHERE owner_id=? AND workspace_id=?",
    args: ids(p),
  };
}
const ownerSelect = `SELECT h.*,w.authorization_generation AS ws_gen FROM ai_transcript_owner_heads h
 JOIN ai_runtime_workspaces w USING(workspace_id,owner_id) WHERE h.owner_id=? AND h.workspace_id=? AND w.enabled=1 AND w.authorization_generation=h.workspace_generation AND h.settings_version IS NOT NULL`;
function materialMatches(got: SourcePolicyMaterial, want: SourcePolicyMaterial) {
  return !!got && (Object.keys(want) as (keyof SourcePolicyMaterial)[]).every((k) => got[k] === want[k]);
}
export class TranscriptAuthorityStore {
  private readonly control: Db;
  private readonly ports: Ports;
  constructor(control: Db, ports: Ports) {
    this.control = control;
    this.ports = ports;
  }
  // Call BEFORE settings/account/disconnect/scope changes. Failed cross-store writes
  // intentionally leave the capability invalid (the owner may save again). Do not
  // delete tombstones or allow stale callbacks to restore a head after reconnect.
  async invalidateOwner(p: Principal): Promise<number> {
    if (!principal(p)) return deny();
    const result = await this.control.tx(
      [
        {
          sql: `INSERT INTO ai_transcript_owner_heads(workspace_id,owner_id,epoch,workspace_generation) SELECT workspace_id,owner_id,1,authorization_generation FROM ai_runtime_workspaces WHERE workspace_id=? AND owner_id=?
       ON CONFLICT(workspace_id) DO UPDATE SET epoch=epoch+1,workspace_generation=excluded.workspace_generation,settings_version=NULL,settings_sha=NULL,account_sha=NULL
       WHERE owner_id=excluded.owner_id RETURNING epoch`,
          args: [p.workspaceId, p.ownerId],
        },
        expireHeads(p),
      ],
      { sql: "EXISTS(SELECT 1 FROM ai_runtime_workspaces WHERE owner_id=? AND workspace_id=?)", args: ids(p) },
    );
    const epoch = result[0]?.[0]?.epoch;
    return positive(epoch) ? epoch : deny();
  }
  async saveOwnerSettings(
    p: Principal,
    ownerReplacement: unknown,
    // From verified, account-bound login/connection notice, never a client argument.
    accountId: string,
    write: (normalizedJson: string) => Promise<number>,
  ) {
    if (!principal(p) || !driveId(accountId)) return deny();
    p = { ownerId: p.ownerId, workspaceId: p.workspaceId };
    const settingsJson = JSON.stringify(validate(ownerReplacement));
    if (new TextEncoder().encode(settingsJson).length > 524288) return deny();
    const [settingsSha, accountSha] = await Promise.all([sha256(settingsJson), sha256(accountId)]);
    const epoch = await this.invalidateOwner(p);
    const version = await write(settingsJson); // Only the guarded workspace INSERT/UPDATE RETURNING version.
    if (!positive(version)) return deny();
    const changed = await this.control.one(
      `UPDATE ai_transcript_owner_heads SET settings_version=?,settings_sha=?,account_sha=?
     WHERE owner_id=? AND workspace_id=? AND epoch=? AND workspace_generation=(SELECT w.authorization_generation FROM ai_runtime_workspaces w WHERE w.owner_id=ai_transcript_owner_heads.owner_id AND w.workspace_id=ai_transcript_owner_heads.workspace_id AND w.enabled=1) RETURNING epoch`,
      [version, settingsSha, accountSha, ...ids(p), epoch],
    );
    return changed?.epoch === epoch;
  }
  async invalidateSource(k: Who) {
    if (!principal(k) || !driveId(k.sourceId)) return deny();
    // Allocate a new source generation under lock. This invalidates all previous
    // previews immediately, including if fetching subsequently fails or we crash.
    const out = await this.control.tx(
      [
        {
          sql: `INSERT INTO ai_preview_authority_heads(owner_id,workspace_id,source_id,generation,valid_until_ms)
      VALUES(?,?,?,1,1) ON CONFLICT(owner_id,workspace_id,source_id) DO UPDATE SET generation=generation+1,valid_until_ms=1
      RETURNING generation,${dbNow} AS started`,
          args: keyed(k),
        },
      ],
      { sql: `EXISTS(${enabled})`, args: ids(k) },
    );
    const row = out[0]?.[0];
    if (!positive(row?.generation) || !positive(row?.started)) return deny();
    return { generation: row.generation, started: row.started };
  }
  async refreshSource(
    key: Who,
    scope?: { accountSha: string; settingsSha: string; folderId: string; project: string },
  ): Promise<boolean> {
    if (!principal(key) || !driveId(key.sourceId)) return false;
    const k = { ownerId: key.ownerId, workspaceId: key.workspaceId, sourceId: key.sourceId };
    const p = { ownerId: k.ownerId, workspaceId: k.workspaceId };
    // No discovery, authority based only on title search, implicit backfill or network at startup.
    try {
      const { generation, started } = await this.invalidateSource(k);
      const h = await this.control.one(ownerSelect, ids(p));
      if (!h || !positive(h.epoch) || !positive(h.settings_version) || !positive(h.ws_gen)) return false;
      const ws = await this.ports.workspace({ ...p });
      if (!ws || ws.ownerId !== p.ownerId || ws.workspaceId !== p.workspaceId) return false;
      const settings = (
        await ws.db.all(
          `SELECT data_json FROM settings WHERE id=1 AND version=? AND typeof(data_json)='text' AND length(CAST(data_json AS BLOB)) BETWEEN 1 AND 524288`,
          [h.settings_version],
        )
      )[0]?.data_json;
      if (typeof settings !== "string" || (await sha256(settings)) !== h.settings_sha) return false;
      const normalized = validate(JSON.parse(settings)),
        cfg = normalized.drive_transcripts;
      if (
        scope &&
        (scope.accountSha !== h.account_sha ||
          scope.settingsSha !== h.settings_sha ||
          !normalized.projects.some((x) => x.name === scope.project) ||
          !cfg.folder_ids.some((f) => f === scope.folderId))
      )
        return false;
      if (!cfg.enabled || !cfg.folder_ids.length || !cfg.folder_ids.every(driveId)) return false;
      const c = await this.ports.credentials({ ...p });
      if (
        !c ||
        c.ownerId !== p.ownerId ||
        c.workspaceId !== p.workspaceId ||
        !driveId(c.accountId) ||
        (await sha256(c.accountId)) !== h.account_sha
      )
        return false;
      const src = await readDirectTranscript(
        this.ports.google,
        c.token,
        c.accountId,
        k.sourceId,
        scope ? [scope.folderId] : cfg.folder_ids,
        cfg.exclude_title_keywords,
      );
      const [bodySha256, titleSha256] = await Promise.all([sha256(src.body), sha256(src.title)]);
      const m: SourcePolicyMaterial = {
        ...k,
        accountSha: String(h.account_sha),
        settingsVersion: h.settings_version,
        settingsSha256: String(h.settings_sha),
        epoch: h.epoch,
        workspaceGeneration: h.ws_gen,
        folderId: src.folderId,
        driveVersion: src.driveVersion,
        sourceRevision: src.sourceRevision,
        bodySha256,
        titleSha256,
      };
      const policy = await this.ports.classify(Object.freeze({ ...m }));
      if (
        !policy ||
        !materialMatches(policy.material, m) ||
        !label(policy.stamp) ||
        !positive(policy.validUntilMs) ||
        !validClasses(policy.inheritedClasses)
      )
        return false;
      const until = expiry(started, policy.validUntilMs);
      await this.control.tx(
        [
          {
            sql: `INSERT INTO ai_verified_transcripts(owner_id,workspace_id,source_id,epoch,head_generation,workspace_generation,source_revision,drive_version,folder_id,body_sha,title_sha,class_json,policy_stamp)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,workspace_id,source_id) DO UPDATE SET epoch=excluded.epoch,head_generation=excluded.head_generation,
        workspace_generation=excluded.workspace_generation,source_revision=excluded.source_revision,drive_version=excluded.drive_version,folder_id=excluded.folder_id,
        body_sha=excluded.body_sha,title_sha=excluded.title_sha,class_json=excluded.class_json,policy_stamp=excluded.policy_stamp`,
            args: [
              ...keyed(k),
              h.epoch,
              generation,
              h.ws_gen,
              src.sourceRevision,
              src.driveVersion,
              src.folderId,
              bodySha256,
              titleSha256,
              JSON.stringify(classes.filter((x) => policy.inheritedClasses.includes(x))),
              policy.stamp,
            ],
          },
          {
            sql: "UPDATE ai_preview_authority_heads SET valid_until_ms=? WHERE owner_id=? AND workspace_id=? AND source_id=? AND generation=?",
            args: [until, ...keyed(k), generation],
          },
          {
            sql: `INSERT INTO ai_runtime_source_heads(workspace_id,kind,source_id,revision) VALUES(?,'transcript',?,?)
          ON CONFLICT(workspace_id,kind,source_id) DO UPDATE SET revision=excluded.revision`,
            args: [k.workspaceId, k.sourceId, src.sourceRevision],
          },
        ],
        {
          sql: `? > ${dbNow} AND EXISTS(SELECT 1 FROM (${ownerSelect}) WHERE epoch=? AND settings_sha=? AND settings_version=? AND account_sha=? AND ws_gen=?)
        AND EXISTS(SELECT 1 FROM ai_preview_authority_heads WHERE owner_id=? AND workspace_id=? AND source_id=? AND generation=? AND valid_until_ms=1)`,
          args: [
            until,
            ...ids(p),
            h.epoch,
            m.settingsSha256,
            h.settings_version,
            m.accountSha,
            h.ws_gen,
            ...keyed(k),
            generation,
          ],
        },
      );
      return true;
    } catch {
      return false;
    }
  }
  // Returns only independently attested head digests. The renderer separately compares the
  // REAL current workspace bytes. Final send/commit also need same-head+expiry Control CAS.
  async resolve(key: Who) {
    if (!principal(key) || !driveId(key.sourceId)) return null;
    const k = { ownerId: key.ownerId, workspaceId: key.workspaceId, sourceId: key.sourceId };
    const p = { ownerId: k.ownerId, workspaceId: k.workspaceId };
    try {
      const db = await this.ports.workspace({ ...p });
      if (!db || db.ownerId !== p.ownerId || db.workspaceId !== p.workspaceId) return null;
      const r: Row | undefined = await this.control.one(
        `SELECT v.*,o.settings_version,o.settings_sha,h.valid_until_ms FROM ai_verified_transcripts v
        JOIN ai_transcript_owner_heads o USING(owner_id,workspace_id,epoch)
        JOIN ai_runtime_workspaces w ON (w.owner_id,w.workspace_id,w.authorization_generation)=(v.owner_id,v.workspace_id,v.workspace_generation) AND w.enabled=1
        JOIN ai_preview_authority_heads h ON (h.owner_id,h.workspace_id,h.source_id,h.generation)=(v.owner_id,v.workspace_id,v.source_id,v.head_generation)
        WHERE v.owner_id=? AND v.workspace_id=? AND v.source_id=? AND h.valid_until_ms>${dbNow}`,
        keyed(k),
      );
      if (!r || !positive(r.settings_version)) return null;
      const inheritedClasses: unknown = JSON.parse(String(r.class_json));
      if (!validClasses(inheritedClasses)) return null;
      return {
        ...k,
        sourceRevision: String(r.source_revision),
        bodySha256: String(r.body_sha),
        titleSha256: String(r.title_sha),
        settingsSha256: String(r.settings_sha),
        settingsVersion: r.settings_version,
        inheritedClasses,
        db: db.db,
        generation: Number(r.head_generation),
        validUntilMs: Number(r.valid_until_ms),
        policyStamp: String(r.policy_stamp),
      };
    } catch {
      return null;
    }
  }

  // Resolve for a private run preview without another Google read. Only return a title
  // whose exact bytes match the approved source and whose whole recipe passes parity.
  // No provider/route/capability is inferred here. Join those independent facts later.
  async previewMaterial(key: Who) {
    const k = { ownerId: key.ownerId, workspaceId: key.workspaceId, sourceId: key.sourceId };
    const att = await this.resolve(k);
    if (!att) return null;
    try {
      const manifest = await inspectHostedTranscript(async () => att, k);
      if (!manifest) return null;
      const [r] = await att.db.all(
        "SELECT title FROM transcripts WHERE file_id=? AND modified_time=? AND length(CAST(title AS BLOB)) BETWEEN 1 AND 2048",
        [k.sourceId, att.sourceRevision],
      );
      if (typeof r?.title !== "string" || !label(r.title) || (await sha256(r.title)) !== att.titleSha256) return null;
      const live = await this.resolve(k);
      if (!live || live.generation !== att.generation || live.validUntilMs !== att.validUntilMs) return null;
      return {
        sourceLabel: r.title,
        generation: att.generation,
        validUntilMs: att.validUntilMs,
        manifest,
        policyStamp: att.policyStamp,
      };
    } catch {
      return null;
    }
  }
}
