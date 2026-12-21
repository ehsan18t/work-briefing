import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { type Preview, TRANSCRIPT_RECIPE, TRANSCRIPT_STAGE } from "../../shared/ai_preview.ts";
import { handleAiConsent } from "../src/ai_consent_api.ts";
import { ConsentStore, type PreviewProof } from "../src/ai_preview.ts";
import type { Db } from "../src/db.ts";
import { errorResponse } from "../src/http.ts";
import { migrations } from "../src/migrations.gen.ts";
import { workspace } from "./money_fixture.ts";

const owner = { ownerId: "o", workspaceId: "w", email: "o@example.invalid" };
const ids = ["a", "b", "c"].map((x) => `00000000-0000-0000-0000-00000000000${x}`);
const preset = "00000000-0000-0000-0000-000000000011";
const target = { stage: TRANSCRIPT_STAGE, source_id: "doc" };
function fixture(t: TestContext) {
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected provider/other network traffic"));
  const { db, sql } = workspace();
  t.after(() => sql.close());
  sql.exec("PRAGMA foreign_keys=ON");
  for (const m of migrations.control) for (const s of m.statements) sql.exec(s);
  sql.exec(`INSERT INTO users(id,email,db_name,db_url,created_at) VALUES('o','o@example.invalid','db','unused','now');
 INSERT INTO ai_settings_versions VALUES('o',8);
 INSERT INTO ai_runtime_workspaces VALUES('w','o',1,10);
 INSERT INTO ai_preview_authority_heads VALUES('o','w','doc',2,4000000000000);
 INSERT INTO ai_presets VALUES('o','${preset}','Chosen order',1,0);
 INSERT INTO ai_bindings VALUES('o','interactive','transcript_extraction','${preset}',1);`);
  ids.forEach((id, i) => {
    sql
      .prepare(
        "INSERT INTO ai_connections VALUES('o',?,?,'deepseek','chat_completions','deepseek-flash',NULL,1,0,2,1,3)",
      )
      .run(id, `named ${3 - i}`);
    sql.prepare("INSERT INTO ai_credentials VALUES('o',?,1,1,'NEVER-PUBLIC-SECRET')").run(id);
    sql.prepare("INSERT INTO ai_preset_routes VALUES('o',?,?,?)").run(preset, i, id);
    sql
      .prepare(
        `INSERT INTO ai_runtime_approvals VALUES('o',?,'PRIVATE-POOL','PRIVATE-DATA','PRIVATE-BUDGET',5,1,2,1,3,?,'["transcripts","identity","project_vocabulary"]')`,
      )
      .run(id, i === 1 ? "paid" : "known_nonbillable");
  });
  const current: PreviewProof = {
    ...owner,
    sourceId: "doc",
    sourceLabel: "Friday planning",
    sourceRevision: "source-r2",
    metadataRevision: "meta-r6",
    renderDigest: "a".repeat(64),
    recipe: TRANSCRIPT_RECIPE,
    generation: 2,
    validUntilMs: 4_000_000_000_000,
    requiredClasses: ["project_vocabulary", "transcripts", "identity"],
    capability: "ready",
    routes: ids.map((id) => ({
      id,
      approvalRevision: 5,
      poolLabel: "synthetic account",
      upstreamLabel: "Synthetic approved destination",
      terms: "verified",
    })),
  };
  let beforeWrite: (() => void) | undefined;
  const wrapping = {
    ...db,
    tx: (s, g, m) => {
      if (g && beforeWrite) {
        const f = beforeWrite;
        beforeWrite = undefined;
        f();
      }
      return db.tx(s, g, m);
    },
  } as Db;
  const store = new ConsentStore(wrapping, async (p, q, _v, selected) =>
    p.ownerId === owner.ownerId && p.workspaceId === owner.workspaceId && q.source_id === "doc"
      ? { ...current, routes: current.routes.filter((r) => selected.includes(r.id)) }
      : null,
  );
  async function raw(
    path: string,
    payload: BodyInit,
    session: typeof owner | null = owner,
    headers: Record<string, string> = {},
  ) {
    try {
      return await handleAiConsent(
        new Request(`https://app.invalid/api/ai/${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "briefing", ...headers },
          body: payload,
        }),
        session,
        store,
      );
    } catch (e) {
      return errorResponse(e);
    }
  }
  const call = (path: string, data: unknown, session: typeof owner | null = owner, headers = {}) =>
    raw(path, JSON.stringify(data), session, headers);
  const preview = async () => {
    const r = await call("preview", target);
    assert.equal(r.status, 200, await r.clone().text());
    return (await r.json()) as Preview;
  };
  const confirmation = (view: Preview) => ({
    preview_id: view.preview_id,
    confirm: true,
    paid: false,
    approved_connection_ids: [ids[0], ids[2]],
    approved_data_classes: view.required_data_classes,
  });
  return {
    db,
    sql,
    store,
    current,
    call,
    raw,
    preview,
    confirmation,
    race: (f: () => void) => {
      beforeWrite = f;
    },
  };
}
test("the preview lists all routes in saved order, exact receipt classes and field categories; it grants nothing", async (t) => {
  const f = fixture(t);
  const v = await f.preview();
  assert.equal(v.capability, "ready_to_confirm");
  assert.equal(v.preset_id, preset);
  assert.equal(v.source_label, "Friday planning");
  assert.deepEqual(
    v.candidates.map((r) => r.connection_id),
    ids,
  );
  assert.deepEqual(
    v.candidates.map((r) => r.status),
    ["eligible", "paid_not_allowed", "eligible"],
  );
  assert.deepEqual(v.required_data_classes, ["transcripts", "identity", "project_vocabulary"]);
  assert.equal(v.possible_fields.length, 4);
  assert.ok(v.preview_id);
  assert.ok(v.expires_ms && v.expires_ms <= Date.now() + 300_000);
  assert.doesNotMatch(JSON.stringify(v), /NEVER-PUBLIC|PRIVATE-|renderDigest|raw_markdown/);
  assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM ai_runtime_grants").get()?.n, 0);
  assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM ai_runtime_attempts").get()?.n, 0);
});
test("a confirmation records exactly the previewed eligible subset: no addition, paid override, reorder, removal, hidden class, or metadata leak", async (t) => {
  const f = fixture(t);
  const v = await f.preview();
  const p = f.confirmation(v);
  for (const diff of [
    { confirm: false },
    { paid: true },
    { approved_connection_ids: [...ids] },
    { approved_connection_ids: [ids[2], ids[0]] },
    { approved_connection_ids: [ids[0]] },
    { approved_data_classes: ["transcripts"] },
    { foo: 1 },
  ]) {
    assert.ok((await f.call("consents", { ...p, ...diff })).status >= 400);
  }
  const [a, b] = await Promise.all([f.call("consents", p), f.call("consents", p)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(await a.json(), await b.json());
  assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM ai_consent_previews WHERE consent_id IS NOT NULL").get()?.n, 1);
  assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM ai_runtime_grants").get()?.n, 0);
});
test("authenticated same-account, CSRF, stage and request boundaries; no cross-tenant/source discovery", async (t) => {
  const f = fixture(t);
  for (const [session, h, status] of [
    [null, {}, 401],
    [owner, { "X-Requested-With": "" }, 403],
    [owner, { Origin: "https://else.invalid" }, 403],
    [owner, { "X-Briefing-Account": "other@example.invalid" }, 409],
  ] as const)
    assert.equal((await f.call("preview", target, session, h as Record<string, string>)).status, status);
  for (const val of [
    { ...target, ownerId: "o" },
    { ...target, stage: "evidence_review" },
    { ...target, preset_override_id: null },
    { ...target, raw_prompt: "no" },
  ])
    assert.equal((await f.call("preview", val)).status, 400);
  assert.equal((await f.call("preview", { ...target, source_id: "not-owned" })).status, 404);
  const p = f.confirmation(await f.preview());
  assert.ok((await f.call("consents", p, { ...owner, workspaceId: "other" })).status >= 400);
  assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM ai_consent_previews WHERE consent_id IS NOT NULL").get()?.n, 0);
});
test("unready source/preset/paid pool/unknown terms cannot enable confirmation", async (t) => {
  const f = fixture(t);
  f.current.capability = "runtime_off";
  let p = await f.preview();
  assert.equal(p.capability, "runtime_off");
  assert.equal(p.preview_id, null);
  f.current.capability = "runner_update";
  assert.equal((await f.preview()).capability, "runner_update");
  f.current.capability = "ready";
  f.sql.prepare("UPDATE ai_bindings SET preset_id=NULL,revision=2").run();
  assert.equal((await f.preview()).capability, "no_preset");
  const v = (await (await f.call("preview", { ...target, preset_override_id: preset })).json()) as Preview;
  assert.equal(v.preset_id, preset);
  assert.equal(f.sql.prepare("SELECT preset_id FROM ai_bindings").get()?.preset_id, null);
  f.sql.prepare("UPDATE ai_bindings SET preset_id=?,revision=3").run(preset);
  f.current.routes = [
    {
      id: "00000000-0000-0000-0000-00000000000a",
      approvalRevision: 5,
      poolLabel: "pool",
      upstreamLabel: "upstream",
      terms: "unknown",
    },
  ];
  p = await f.preview();
  assert.deepEqual(
    p.candidates.map((r) => r.status),
    ["terms_not_verified", "paid_not_allowed", "unverified_pool"],
  );
  assert.equal(p.preview_id, null);
  f.current.requiredClasses = ["transcripts"];
  assert.equal((await f.call("preview", target)).status, 404);
});
test("metadata, source and policy mutations invalidate old previews even if the user-selected lists look identical", async (t) => {
  const f = fixture(t);
  const p = f.confirmation(await f.preview());
  f.current.metadataRevision = "meta-new";
  assert.equal((await f.call("consents", p)).status, 409);
  const q = f.confirmation(await f.preview());
  f.current.renderDigest = "b".repeat(64);
  assert.equal((await f.call("consents", q)).status, 409);
  const x = f.confirmation(await f.preview());
  f.sql.prepare("UPDATE ai_runtime_approvals SET budget_policy_id='changed'").run();
  assert.equal((await f.call("consents", x)).status, 409);
  const y = f.confirmation(await f.preview());
  f.sql.prepare("UPDATE ai_consent_previews SET expires_ms=1 WHERE id=?").run(y.preview_id);
  assert.equal((await f.call("consents", y)).status, 409);
});
for (const [what, edit] of [
  ["permission", "UPDATE ai_runtime_approvals SET active=0"],
  ["settings", "UPDATE ai_settings_versions SET revision=9"],
  ["committed scope", "UPDATE ai_preview_authority_heads SET generation=3"],
  ["workspace", "UPDATE ai_runtime_workspaces SET enabled=0"],
] as const) {
  test(`${what} change at control write boundary rolls back confirmation`, async (t) => {
    const f = fixture(t);
    const p = f.confirmation(await f.preview());
    f.race(() => f.sql.exec(edit));
    assert.equal((await f.call("consents", p)).status, 409);
    assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM ai_consent_previews WHERE consent_id IS NOT NULL").get()?.n, 0);
  });
}
test("consumption is a one-time guarded control write, retry-safe on rollback and never a dispatch or grant", async (t) => {
  const f = fixture(t);
  const p = f.confirmation(await f.preview());
  const r = await f.call("consents", p);
  const receipt = (await r.json()) as { consent_id: string };
  const a = await f.store.prepareConsumption(owner, receipt.consent_id, "run-a"),
    b = await f.store.prepareConsumption(owner, receipt.consent_id, "run-b");
  await assert.rejects(f.db.tx([a.mark, { sql: "SELECT * FROM missing_table" }], a.guard));
  const results = await Promise.allSettled([f.db.tx([a.mark], a.guard), f.db.tx([b.mark], b.guard)]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal((await f.call("consents", p)).status, 409);
  await assert.rejects(f.store.prepareConsumption(owner, receipt.consent_id, "run-c"));
  assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM ai_runtime_dispatches").get()?.n, 0);
});

test("separate DB statements can cross expiry after the write-lock decision without losing the consumption mark", async (t) => {
  const f = fixture(t);
  const p = f.confirmation(await f.preview());
  const r = await f.call("consents", p);
  assert.equal(r.status, 200);
  const receipt = (await r.json()) as { consent_id: string; expires_ms: number };
  const a = await f.store.prepareConsumption(owner, receipt.consent_id, "guarded-queue");
  assert.equal(a.expiresMs, receipt.expires_ms);
  assert.equal(a.authorityValidUntilMs, f.current.validUntilMs);
  assert.equal(a.authorityGeneration, 2);
  assert.equal(a.metadataRevision, "meta-r6");
  assert.equal(a.renderDigest, "a".repeat(64));
  assert.deepEqual(a.approvedConnectionIds, [ids[0], ids[2]]);
  assert.equal(a.paid, false);
  // Model the same SQL transaction with a different wall-clock value in each statement.
  // A clock predicate on R1's UPDATE would yield zero rows while its next INSERT committed.
  const dbClock = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
  const at = (sql: string, ms: number) => sql.replaceAll(dbClock, String(ms));
  f.sql.exec("CREATE TABLE actual_queue(id TEXT PRIMARY KEY)");
  const queue = { sql: "INSERT INTO actual_queue VALUES('guarded-queue')" };
  const lateGuard = { ...a.guard, sql: at(a.guard.sql, receipt.expires_ms + 1) };
  await assert.rejects(f.db.tx([a.mark, queue], lateGuard));
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM actual_queue").get()?.n, 0);
  const justInTime = { ...a.guard, sql: at(a.guard.sql, receipt.expires_ms - 1) };
  const laterMark = { ...a.mark, sql: at(a.mark.sql, receipt.expires_ms + 1) };
  await f.db.tx([laterMark, queue], justInTime);
  assert.equal(
    f.sql.prepare("SELECT consumed_by_run AS run FROM ai_consent_previews WHERE consent_id=?").get(receipt.consent_id)
      ?.run,
    "guarded-queue",
  );
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM actual_queue").get()?.n, 1);
});
test("unknown or changed source display label and sliding authority expiration cannot reuse a prior confirmation", async (t) => {
  const f = fixture(t);
  const p = f.confirmation(await f.preview());
  f.current.sourceLabel = "Changed title";
  assert.equal((await f.call("consents", p)).status, 409);
  const q = f.confirmation(await f.preview());
  f.current.validUntilMs += 1000;
  assert.equal((await f.call("preview", target)).status, 404);
  f.sql.prepare("UPDATE ai_preview_authority_heads SET valid_until_ms=?").run(f.current.validUntilMs);
  assert.equal((await f.call("consents", q)).status, 409);
  f.current.sourceLabel = "";
  assert.equal((await f.call("preview", target)).status, 404);
});
test("rejects duplicate permission keys before deserialization, including escaped equivalents", async (t) => {
  const f = fixture(t);
  const p = f.confirmation(await f.preview());
  const json = JSON.stringify(p);
  for (const prefix of [
    '"confirm":false,',
    '"paid":true,',
    String.raw`"conf\u0069rm":false,`,
    String.raw`"p\u0061id":true,`,
  ]) {
    assert.equal((await f.raw("consents", `{${prefix}${json.slice(1)}`)).status, 400);
  }
  assert.equal(
    (await f.raw("consents", ` ${json} \n`, owner, { "Content-Type": "Application/JSON; charset=UTF-8" })).status,
    200,
  );
  assert.equal((await f.raw("consents", json, owner, { "Content-Type": "text/application/json" })).status, 415);
  assert.equal(
    (await f.raw("consents", json, owner, { "Content-Type": "application/json; charset=latin1" })).status,
    415,
  );
});
test("caps a byte stream before reading invalid or oversized data, rejecting malformed UTF-8", async (t) => {
  const f = fixture(t);
  const asUtf8 = new TextEncoder().encode(JSON.stringify(target));
  const invalid = Uint8Array.from([0xff, ...asUtf8]);
  assert.equal((await f.raw("preview", invalid)).status, 400);
  assert.equal((await f.raw("preview", `${" ".repeat(16384)}{}`)).status, 413);
  for (const invalidGrammar of [
    '{"stage":truefalse}',
    '{"stage":{"nested":"shape"}}',
    '{"stage":["good",]}',
    '{"stage":"\\z"}',
  ]) {
    assert.equal((await f.raw("preview", invalidGrammar)).status, 400);
  }
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM ai_consent_previews").get()?.n, 0);
});
