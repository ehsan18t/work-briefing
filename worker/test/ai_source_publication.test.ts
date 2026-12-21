import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { sourcePublication } from "../src/ai_source_publication.ts";
import { handleApi } from "../src/api.ts";
import { handleAuth } from "../src/auth.ts";
import { b64url, sha256 } from "../src/crypto.ts";
import { Db } from "../src/db.ts";
import { accessToken } from "../src/google.ts";
import { errorResponse } from "../src/http.ts";
import { handleMcp } from "../src/mcp.ts";
import { GOOGLE_SCOPES, validate } from "../src/settings.ts";
import type { User } from "../src/users.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function fixture(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  const { session } = await moneyWorker(t, db, sql);
  const url = "https://workspace.invalid",
    env = {
      CONTROL_DB_URL: "https://control.invalid",
      TURSO_GROUP_TOKEN: "synthetic",
      GOOGLE_CLIENT_ID: "fixture",
      APP_URL: "https://app.invalid",
      APP_KEY: b64url(new Uint8Array(32)),
    } as Env;
  const install = { ownerId: "owner", workspaceId: "space", generation: 3, dbUrl: url, controlDb: db, workspaceDb: db };
  const user = { id: "owner", db_url: url } as User;
  sql.exec(`INSERT INTO ai_runtime_workspaces VALUES('space','owner',1,2);
 INSERT INTO ai_hosted_installations VALUES('space',3,'r','4','9','t','sha','digest','origin',1,900,9999999999999);
 INSERT INTO ai_hosted_workspace_enrollment VALUES(1,'owner','space');`);
  settings.drive_transcripts.enabled = true;
  settings.drive_transcripts.folder_ids = ["folder", "also-enabled"];
  settings.projects = [
    {
      name: "Example",
      shorthand: "",
      keywords: [],
      chat_spaces: [],
      github_repos: [],
      jira_site: "",
      jira_email: "",
      jira_project_keys: [],
      jira_handed_off_statuses: [],
    },
  ];
  const full = validate(settings),
    title = "Private fixture",
    content = "test body",
    scopes = GOOGLE_SCOPES.drive_transcripts?.join(" ") ?? "";
  const args = [
    "space",
    "owner",
    "doc",
    3,
    2,
    await sha256("perm-a"),
    "folder",
    "Example",
    await sha256(JSON.stringify(full)),
    await sha256(title),
    await sha256(content),
    "8",
    "rev",
    '["transcripts","identity","project_vocabulary"]',
    "attested",
    9999999999999,
  ];
  const insert = () =>
    sql.prepare(`INSERT INTO ai_hosted_source_policy VALUES(${args.map(() => "?").join(",")})`).run(...args);
  insert();
  const marker = {
    account: "perm-a",
    canDownload: true,
    driveVersion: "8",
    selected: "a",
    scopes,
    afterExport: () => {},
    body: content,
    folder: "folder",
    refreshError: false,
    installed: true,
    googleCalls: [] as string[],
  };
  const google = async (raw: string, init: RequestInit) => {
    marker.googleCalls.push(raw);
    if (raw === "https://oauth2.googleapis.com/token") {
      const params = init.body as URLSearchParams;
      if (params.get("grant_type") === "authorization_code") {
        const claims = {
          sub: marker.selected,
          email: `${marker.selected}@example.invalid`,
          aud: "fixture",
          iss: "accounts.google.com",
          email_verified: true,
        };
        return Response.json({
          id_token: `x.${b64url(new TextEncoder().encode(JSON.stringify(claims)))}.x`,
          refresh_token: `refresh-${marker.selected}`,
          access_token: "callback",
          scope: marker.scopes,
        });
      }
      assert.equal(params.get("grant_type"), "refresh_token");
      assert.equal(init.redirect, "error");
      return marker.refreshError
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : Response.json({ access_token: "fresh", scope: marker.scopes, expires_in: 3600 });
    }
    if (raw.startsWith("https://oauth2.googleapis.com/revoke?token=")) return new Response(null);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    if (raw === "https://www.googleapis.com/drive/v3/about?fields=user(permissionId)")
      return Response.json({ user: { permissionId: marker.account } });
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer fresh");
    if (
      raw ===
      "https://www.googleapis.com/drive/v3/files/doc?supportsAllDrives=true&fields=id,mimeType,parents,trashed,modifiedTime,version,capabilities(canDownload)"
    )
      return Response.json({
        id: "doc",
        mimeType: "application/vnd.google-apps.document",
        parents: [marker.folder],
        trashed: false,
        modifiedTime: "rev",
        version: marker.driveVersion,
        capabilities: { canDownload: marker.canDownload },
      });

    if (
      raw ===
      "https://www.googleapis.com/drive/v3/files/doc?supportsAllDrives=true&fields=id,name,mimeType,parents,trashed,modifiedTime,version"
    )
      return Response.json({
        id: "doc",
        name: title,
        mimeType: "application/vnd.google-apps.document",
        parents: [marker.folder],
        trashed: false,
        modifiedTime: "rev",
        version: "8",
      });
    if (raw.startsWith("https://docs.googleapis.com/v1/documents/doc?"))
      return Response.json({ documentId: "doc", title, tabs: [{ tabProperties: { tabId: "t.0" } }] });
    if (raw === "https://www.googleapis.com/drive/v3/files/doc/export?mimeType=text%2Fmarkdown") {
      marker.afterExport();
      return new Response(marker.body);
    }
    return assert.fail("unexpected transport");
  };
  t.mock.method(globalThis, "fetch", google);
  const pub = sourcePublication(env, async () => (marker.installed ? install : null), google);
  const api = async (
    path: string,
    raw: string,
    opts: { method?: string; session?: string; csrf?: string; extra?: Record<string, string> } = {},
  ) => {
    const req = new Request(env.APP_URL + path, {
      method: opts.method ?? "POST",
      headers: {
        Cookie: `wb_session=${opts.session ?? session}`,
        "Content-Type": "application/json",
        "X-Requested-With": opts.csrf ?? "briefing",
        ...opts.extra,
      },
      ...(opts.method === "GET" ? {} : { body: raw }),
    });
    try {
      return await handleApi(req, env, new URL(req.url), undefined, null, pub);
    } catch (e) {
      return errorResponse(e);
    }
  };
  const auth = (path: string, cookie = "") => {
    const req = new Request(env.APP_URL + path, { headers: { Cookie: `wb_session=${session}; ${cookie}` } });
    return handleAuth(req, env, new URL(req.url), pub);
  };
  const cookie = (r: Response) => r.headers.get("set-cookie")?.split(";")[0] ?? "";
  async function oauth(start = "/auth/google/start?mode=connect", c = "") {
    const initial = await auth(start, c);
    assert.equal(initial.status, 302);
    const state = new URL(initial.headers.get("location") ?? "").searchParams.get("state");
    return auth(`/auth/google/callback?state=${state}&code=fixture`, cookie(initial));
  }
  const bot = "wbb_synthetic";
  sql.prepare("UPDATE users SET bot_key_hash=? WHERE id='owner'").run(await sha256(bot));
  const notice = async () => {
    const req = new Request(`${env.APP_URL}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bot}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "update_notification_settings", arguments: { quiet_start: "21:47" } },
      }),
    });
    const res = await handleMcp(req, env);
    return (await res.json()).result;
  };
  const verify = () => api("/api/ai/transcripts/verify", '{"source_id":"doc"}');
  const save = (version?: number) =>
    api(
      "/api/settings",
      JSON.stringify({
        version: version ?? sql.prepare("SELECT version FROM settings WHERE id=1").get()?.version,
        settings: full,
      }),
      { method: "PUT" },
    );
  const head = () =>
    sql.prepare("SELECT valid_until_ms FROM ai_preview_authority_heads WHERE source_id='doc'").get()?.valid_until_ms ??
    1;
  return { api, notice, oauth, cookie, save, verify, head, sql, db, user, env, pub, session, marker, insert };
}
test("owner settings + actual approved OAuth callback bootstraps one exact source without runtime, dispatch, or leaked data", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.save()).status, 200);
  assert.deepEqual(await (await f.verify()).json(), { status: "not_verifiable" });
  assert.equal(f.marker.googleCalls.length, 0);
  assert.equal((await f.oauth()).status, 302);
  assert.deepEqual(await (await f.verify()).json(), { status: "not_verifiable" }); // no adoption
  assert.equal((await f.save()).status, 200);
  assert.deepEqual(await (await f.verify()).json(), { status: "verified" });
  assert.ok(Number(f.head()) > Date.now());
  const before = f.marker.googleCalls.length;
  assert.deepEqual(await (await f.api("/api/ai/transcripts/verify", '{"source_id":"unapproved"}')).json(), {
    status: "not_verifiable",
  });
  assert.equal(f.marker.googleCalls.length, before);
  assert.equal((await f.save(1)).status, 409);
  assert.equal(f.head(), 1);
  assert.equal((await f.save()).status, 200);
  f.marker.folder = "also-enabled";
  f.marker.googleCalls.length = 0;
  assert.deepEqual(await (await f.verify()).json(), { status: "not_verifiable" });
  assert.ok(!f.marker.googleCalls.some((u) => u.includes("/export") || u.includes("docs.googleapis.com")));
});
test("verify requires the exact owner session, same origin, CSRF header and a single literal ID; a runner row cannot enroll, bind or attest", async (t) => {
  const f = await fixture(t),
    url = "/api/ai/transcripts/verify",
    body = '{"source_id":"doc"}';
  assert.equal((await f.api(url, body, { csrf: "" })).status, 403);
  assert.equal((await f.api(url, body, { extra: { Origin: "https://elsewhere.invalid" } })).status, 403);
  assert.equal((await f.api(url, body, { session: "runner-key" })).status, 401);
  assert.equal((await f.api(`${url}?extra=1`, body)).status, 404);
  assert.equal((await f.api(url, body, { extra: { Authorization: "Bearer runner" } })).status, 404);
  f.sql.exec(
    "INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('other','b@b','other','https://other.invalid','now')",
  );
  f.sql
    .prepare("INSERT INTO sessions(hash,user_id,created_at,expires_at) VALUES(?,'other','now','9999-01-01')")
    .run(await sha256("someone-else"));
  assert.equal((await f.api(url, body, { session: "someone-else" })).status, 404);
  for (const raw of [
    '{"source_id":"doc","source_id":"doc"}',
    '{"source_id":"doc","project":"guess"}',
    '{"source_id":"../wrong"}',
    `{"source_id":"${"a".repeat(600)}"}`,
  ])
    assert.equal((await f.api(url, raw)).status, 400);
  f.sql.exec(
    `UPDATE google_connection SET generation=55,scopes='fake',email='owner@example.invalid',refresh_token_enc='fake',status='connected'; INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,updated_at) VALUES('doc','Private fixture','rev','test body','now');`,
  );
  assert.equal((await f.save()).status, 200);
  assert.deepEqual(await (await f.verify()).json(), { status: "not_verifiable" });
  assert.equal(f.marker.googleCalls.length, 0);
});
test("account mismatch and material rejection retire heads; policy removal/restore while Google reads never republishes", async (t) => {
  const f = await fixture(t);
  await f.oauth();
  await f.save();
  assert.deepEqual(await (await f.verify()).json(), { status: "verified" });
  f.marker.account = "unexpected";
  assert.deepEqual(await (await f.verify()).json(), { status: "not_verifiable" });
  assert.equal(f.head(), 1);
  f.marker.account = "perm-a";
  f.marker.body = "unapproved";
  assert.deepEqual(await (await f.verify()).json(), { status: "not_verifiable" });
  f.marker.body = "test body";
  f.marker.afterExport = () => {
    f.sql.exec("DELETE FROM ai_hosted_source_policy");
    f.insert();
  };
  assert.deepEqual(await (await f.verify()).json(), { status: "not_verifiable" });
  assert.equal(f.head(), 1);
  f.marker.afterExport = () => {};
  assert.deepEqual(await (await f.verify()).json(), { status: "verified" });
  f.sql.exec("DELETE FROM ai_hosted_source_policy");
  assert.equal(f.head(), 1);
});
test("unconfirmed switch has no effect; approved account/scope switch, corrupt grant, invalid_grant and disconnect never restore earlier proof", async (t) => {
  const f = await fixture(t);
  await f.oauth();
  await f.save();
  await f.verify();
  f.marker.selected = "other";
  f.marker.account = "perm-b";
  const prompt = await f.oauth();
  assert.equal(prompt.status, 409);
  assert.ok(Number(f.head()) > Date.now());
  const link = (await prompt.text()).match(/href="([^"]*switch=[^"]+)"/)?.[1]?.replace("&amp;", "&");
  assert.ok(link);
  const changed = await f.oauth(link, f.cookie(prompt));
  assert.equal(changed.status, 302);
  assert.equal(f.head(), 1);
  await f.save();
  f.marker.googleCalls.length = 0;
  assert.deepEqual(await (await f.verify()).json(), { status: "not_verifiable" });
  assert.equal(f.marker.googleCalls.length, 0);
  f.marker.account = "perm-a";
  await f.oauth();
  await f.save();
  await f.verify();
  assert.ok(Number(f.head()) > Date.now());
  f.marker.scopes = "openid";
  await accessToken(f.env, f.db, f.user);
  assert.equal(f.head(), 1);
  f.marker.scopes = GOOGLE_SCOPES.drive_transcripts?.join(" ") ?? "";
  await f.oauth();
  await f.save();
  await f.verify();
  f.marker.installed = false;
  f.marker.refreshError = true;
  await assert.rejects(() => accessToken(f.env, f.db, f.user));
  assert.equal(f.head(), 1);
  f.marker.installed = true;
  f.marker.refreshError = false;
  await f.oauth();
  await f.save();
  await f.verify();
  f.sql.exec("UPDATE google_connection SET refresh_token_enc='copied'");
  assert.equal(await f.pub.source.credentials({ ownerId: "owner", workspaceId: "space" }), null);
  assert.equal((await f.api("/api/google/disconnect", "{}")).status, 200);
  assert.equal(f.head(), 1);
});
test("revocation after durable settings CAS and before head write cannot publish a stale approval", async (t) => {
  const f = await fixture(t);
  await f.oauth();
  await f.save();
  await f.verify();
  const original = Db.prototype.all;
  t.mock.method(Db.prototype, "all", async function (this: Db, ...args: Parameters<typeof original>) {
    const rows = await original.apply(this, args);
    if (args[0].includes("INSERT INTO settings(id, version")) await f.pub.beginChange(f.db, f.user);
    return rows;
  });
  assert.equal((await f.save()).status, 409);
  assert.equal(f.head(), 1);
  assert.deepEqual(await (await f.verify()).json(), { status: "not_verifiable" });
});
test("the actual MCP notification mutation can expire owner proof, but cannot republish merged Workspace settings", async (t) => {
  const f = await fixture(t);
  await f.oauth();
  await f.save();
  await f.verify();
  assert.ok(Number(f.head()) > Date.now());
  const before = f.marker.googleCalls.length;
  const result = await f.notice();
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.notifications.quiet_start, "21:47");
  assert.equal(f.head(), 1);
  assert.deepEqual(await (await f.verify()).json(), { status: "not_verifiable" });
  assert.equal(f.marker.googleCalls.length, before);
  assert.equal(f.sql.prepare("SELECT account_id FROM ai_hosted_google_bindings").get()?.account_id, "perm-a");
});
test("real 0012 pending apply refuses source policy deletion, settings commit and OAuth disconnect before either external revocation or Workspace mutation", async (t) => {
  const f = await fixture(t);
  await f.oauth();
  await f.save();
  await f.verify();
  const digest = "d".repeat(64);
  // The covenant joins an intent, attempt and permit. Historical references outside this
  // covenant are synthetic; no run/grant/provider or Workspace apply is constructed here.
  f.sql.exec(`PRAGMA foreign_keys=OFF;
 INSERT INTO ai_hosted_intents VALUES('run','consent','space','owner','active',2,1,1,'doc','rev','meta','${digest}','transcript.extract.legacy-yaml:v1','${digest}',NULL,'p',1,'[]','[]','[]','{}','{}',9999999999999,1,100,NULL);
 INSERT INTO ai_runtime_attempts VALUES('attempt','space','run','transcript_extraction','unit','manifest',0,'connection',1,100,'reserved',NULL,'p',1,1,1,1,1);
 INSERT INTO ai_hosted_apply_permits(attempt_id,run_id,nonce,source_body_sha,until_ms,state) VALUES('attempt','run','nonce','${digest}',1,'pending');`);
  const v = f.sql.prepare("SELECT version FROM settings WHERE id=1").get()?.version,
    before = f.marker.googleCalls.length;
  assert.throws(() => f.sql.exec("DELETE FROM ai_hosted_source_policy"), /pending hosted apply/);
  assert.equal((await f.save()).status, 409);
  const notice = await f.notice();
  assert.equal(notice.isError, true);
  assert.equal(JSON.parse(notice.content[0].text).error, "hosted_apply_pending");
  assert.equal(f.sql.prepare("SELECT version FROM settings WHERE id=1").get()?.version, v);
  assert.equal((await f.api("/api/google/disconnect", "{}")).status, 409);
  assert.equal(f.marker.googleCalls.length, before);
  assert.equal(f.sql.prepare("SELECT status FROM google_connection WHERE id=1").get()?.status, "connected");
  assert.ok(Number(f.head()) > Date.now());
});

test("fresh ACL/direct revision is checked separately on every candidate with one request-local, sealed grant refresh", async (t) => {
  const f = await fixture(t);
  await f.oauth();
  await f.save();
  await f.verify();
  const grant = f.sql.prepare("SELECT ticket,grant_enc,grant_scopes FROM ai_hosted_google_bindings").get();
  assert.ok(
    grant &&
      typeof grant.ticket === "string" &&
      typeof grant.grant_enc === "string" &&
      typeof grant.grant_scopes === "string",
  );
  const material = {
    ownerId: "owner",
    workspaceId: "space",
    sourceId: "doc",
    sourceRevision: "rev",
    driveVersion: "8",
    folderId: "folder",
    googleTicket: grant.ticket,
    googleGrantEnc: grant.grant_enc,
    googleScopes: grant.grant_scopes,
  };
  f.marker.googleCalls.length = 0;
  assert.equal(await f.pub.current(material), true);
  f.marker.canDownload = false;
  assert.equal(await f.pub.current(material), false);
  f.marker.canDownload = true;
  f.marker.driveVersion = "9";
  assert.equal(await f.pub.current(material), false);
  assert.equal(f.marker.googleCalls.filter((url) => url === "https://oauth2.googleapis.com/token").length, 1);
  assert.equal(f.marker.googleCalls.filter((url) => url.includes("capabilities(canDownload)")).length, 3);
  assert.equal(await f.pub.current({ ...material, googleTicket: crypto.randomUUID() }), false);
  assert.equal(f.marker.googleCalls.length, 4);
});

test("authenticated status advertises verification only on the same installed publication path, including before any source or route", async (t) => {
  const f = await fixture(t);
  const status = (s?: string) => f.api("/api/ai/runner/status", "", { method: "GET", ...(s ? { session: s } : {}) });
  const initial = await status();
  assert.equal(initial.status, 200);
  const info = await initial.json();
  assert.equal(info.enrolled, true);
  assert.equal(info.runtime, "off");
  assert.equal(info.transcript_verification, true);
  assert.equal(f.marker.googleCalls.length, 0);
  assert.equal((await status("legacy-job-key")).status, 401);
  f.marker.installed = false;
  assert.equal(Object.hasOwn(await (await status()).json(), "transcript_verification"), false);
  f.marker.installed = true;
  f.sql.exec("DROP TABLE ai_hosted_source_policy");
  assert.equal(Object.hasOwn(await (await status()).json(), "transcript_verification"), false);
  assert.equal((await f.verify()).status, 404);
});
