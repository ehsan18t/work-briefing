import assert from "node:assert/strict";
import { test } from "node:test";
import { TRANSCRIPT_FIELDS } from "../../../../shared/ai_preview.ts";
import { api, bindAccount } from "../../api.ts";
import { assertCatalog, assertPreview, assertStatus, runnerReady } from "./hosted/guards.ts";

const owner = "user@example.invalid";
const uid = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const status = {
  v: 1,
  stage: "transcript_extraction",
  enrolled: true,
  runtime: "ready",
  reason: "ready",
  repository: "example/runner",
  release_tag: "v1",
  release_sha: "a".repeat(40),
};
const classes = ["transcripts", "identity", "project_vocabulary"];
const route = {
  connection_id: uid(3),
  position: 0,
  name: "Account A",
  provider: "gemini",
  model: "fixture",
  protocol: "generate_content",
  billing: "known_nonbillable",
  terms: "verified",
  status: "eligible",
  account_pool_label: "fixture",
  upstream_label: "fixture",
  possible_data_classes: classes,
};
function preview() {
  return {
    stage: "transcript_extraction",
    context: "interactive",
    source_id: "source",
    source_label: "Name",
    source_revision: "rev",
    preset_id: uid(9),
    preset_name: "Chosen",
    preset_revision: 2,
    required_data_classes: classes,
    possible_fields: TRANSCRIPT_FIELDS,
    candidates: [
      route,
      { ...route, position: 1, name: "Metered", connection_id: uid(5), billing: "paid", status: "paid_not_allowed" },
      { ...route, position: 2, name: "Account B", connection_id: uid(4) },
    ],
    capability: "ready_to_confirm",
    preview_id: uid(1),
    expires_ms: Date.now() + 100000,
  };
}

test("new status and committed catalog, not legacy settings, gate the hosted UI", () => {
  assert.equal(runnerReady(assertStatus(status)), true);
  for (const s of [
    { ...status, reason: "unverified" },
    { ...status, runtime: "off" },
    { ...status, enrolled: false },
    { ...status, release_sha: null },
    { ...status, repository: null },
    undefined,
  ])
    assert.equal(!!runnerReady(s), false);
  assert.throws(() => assertStatus({ capabilities: { configuration: true, runtime: true } }));
  assert.throws(() =>
    assertCatalog({
      sources: [
        { id: "x", label: "a" },
        { id: "x", label: "b" },
      ],
      presets: [],
    }),
  );
  assert.throws(() => assertCatalog({ sources: [{ id: "x", label: "\n" }], presets: [] }));
  const presets = [{ id: uid(9), name: "Chosen" }];
  assert.equal(assertCatalog({ sources: [], presets }).bound_preset_id, null);
  assert.equal(assertCatalog({ sources: [], presets, bound_preset_id: uid(9) }).bound_preset_id, uid(9));
  assert.throws(() => assertCatalog({ sources: [], presets, bound_preset_id: uid(10) }));
});
test("redacted fixed endpoint calls bind owner and retain saved route order, skipping paid and never falling back", async (t) => {
  const p = preview();
  const writes = [];
  const run = { id: uid(8), stage: "transcript_extraction", state: "held" };
  const consent = { consent_id: uid(6), expires_ms: p.expires_ms };
  const routes = {
    "/api/ai/runner/status": status,
    "/api/ai/transcripts": { sources: [{ id: "source", label: "Name" }], presets: [] },
    "/api/ai/preview": p,
    "/api/ai/consents": consent,
    "/api/runs/with-ai": { created: true, run },
    [`/api/runs/with-ai/${uid(8)}`]: { run },
    "/api/runs/with-ai/current": { run },
    [`/api/runs/with-ai/by-consent/${uid(6)}`]: { run: null },
    "/api/runs/with-ai/pending-start": { pending_start_id: uid(10) },
    [`/api/runs/with-ai/pending-start/by-consent/${uid(6)}`]: { pending_start_id: null },
  };
  t.mock.method(globalThis, "fetch", (url, init) => {
    assert.ok(Object.hasOwn(routes, url));
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.headers["X-Briefing-Account"], owner);
    assert.equal(init.headers["X-Requested-With"], "briefing");
    if (init.method === "POST") writes.push([url, JSON.parse(init.body)]);
    return Response.json(routes[url]);
  });
  bindAccount(owner);
  try {
    await assert.rejects(api.hostedStatus("other@example.invalid"));
    assert.deepEqual(await api.hostedStatus(owner), status);
    await api.hostedCatalog(owner);
    assert.deepEqual(await api.hostedPreview(owner, "source", ""), p);
    assert.deepEqual(await api.hostedConsent(owner, p), consent);
    assert.deepEqual(await api.hostedStart(owner, consent), run);
    assert.deepEqual(await api.hostedRun(owner, run.id), run);
    assert.deepEqual(await api.hostedCurrent(owner), run);
    assert.equal(await api.hostedByConsent(owner, consent.consent_id), null);
    assert.equal(await api.hostedPendingStart(owner), uid(10));
    assert.equal(await api.hostedPendingStart(owner, consent.consent_id), null);
    assert.deepEqual(writes, [
      ["/api/ai/preview", { stage: "transcript_extraction", source_id: "source" }],
      [
        "/api/ai/consents",
        {
          preview_id: p.preview_id,
          confirm: true,
          paid: false,
          approved_connection_ids: [uid(3), uid(4)],
          approved_data_classes: classes,
        },
      ],
      ["/api/runs/with-ai", { consent_id: uid(6) }],
    ]);
  } finally {
    bindAccount("");
  }
});
test("mismatched target, scope, order, paid route or missing proof cannot authorize a write", async (t) => {
  const p = preview();
  t.mock.method(globalThis, "fetch", () => assert.fail("no request authorized"));
  bindAccount(owner);
  try {
    for (const change of [
      { context: "morning" },
      { possible_fields: [] },
      { required_data_classes: ["transcripts"] },
      { source_label: "" },
      { preset_id: null },
      { preview_id: null },
      { candidates: [{ ...route, position: 1 }] },
      { candidates: [route, route] },
      { candidates: [{ ...route, terms: "unknown" }] },
      { candidates: [{ ...route, billing: "paid" }] },
      { candidates: [{ ...route, account_pool_label: null }] },
    ]) {
      await assert.rejects(api.hostedConsent(owner, { ...p, ...change }));
    }
    assert.throws(() => assertPreview(p, "different", ""));
    assert.throws(() => assertPreview(p, "source", uid(77)));
    await assert.rejects(api.hostedConsent(owner, { ...p, expires_ms: Date.now() - 1 }));
    await assert.rejects(api.hostedStart(owner, { consent_id: uid(6), expires_ms: Date.now() - 1 }));
    await assert.rejects(api.hostedRun(owner, "../../x"));
    await assert.rejects(api.hostedByConsent(owner, "../../x"));
    await assert.rejects(api.hostedByConsent("other@example.invalid", uid(6)));
    await assert.rejects(api.hostedCurrent("other@example.invalid"));
  } finally {
    bindAccount("");
  }
});
test("missing, refused or ambiguous start response sends one request and never legacy", async (t) => {
  const writes = [];
  const responses = [
    new Response("", { status: 503 }),
    Response.json({ run: { id: uid(2), state: "queued" }, created: true }),
    null,
  ];
  t.mock.method(globalThis, "fetch", (url, init) => {
    writes.push([url, init.method]);
    const r = responses.shift();
    if (r) return r;
    throw Error("lost response");
  });
  bindAccount(owner);
  try {
    for (let n = 0; n < 3; n++)
      await assert.rejects(api.hostedStart(owner, { consent_id: uid(6), expires_ms: Date.now() + 5000 }));
    assert.deepEqual(writes, Array(3).fill(["/api/runs/with-ai", "POST"]));
  } finally {
    bindAccount("");
  }
});

test("malformed or unauthorized lookup is not equivalent to a confirmed empty result", async (t) => {
  const reads = [];
  const responses = [
    Response.json({}),
    Response.json({ run: { id: uid(8), stage: "task_extraction", state: "running" } }),
    Response.json({ error: "signed_out" }, { status: 401 }),
  ];
  t.mock.method(globalThis, "fetch", (url, init) => {
    reads.push([url, init.method]);
    return responses.shift();
  });
  bindAccount(owner);
  try {
    await assert.rejects(api.hostedCurrent(owner));
    await assert.rejects(api.hostedByConsent(owner, uid(6)));
    await assert.rejects(api.hostedByConsent(owner, uid(6)));
    assert.deepEqual(reads, [
      ["/api/runs/with-ai/current", "GET"],
      [`/api/runs/with-ai/by-consent/${uid(6)}`, "GET"],
      [`/api/runs/with-ai/by-consent/${uid(6)}`, "GET"],
    ]);
  } finally {
    bindAccount("");
  }
});

test("unqueued cancellation is explicit and accepts only fenced or queue-won receipts", async (t) => {
  const messages = [];
  const run = { id: uid(8), stage: "transcript_extraction", state: "held" };
  const replies = [
    { cleared: true, run: null },
    { cleared: false, run },
    { cleared: true, run },
    { cleared: false, run: null },
    { pending_start_id: "corrupt" },
  ];
  bindAccount(owner);
  t.mock.method(globalThis, "fetch", (path, init) => {
    assert.equal(init.headers["X-Briefing-Account"], owner);
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    messages.push([init.method, path]);
    return Response.json(replies.shift());
  });
  try {
    await assert.rejects(api.hostedPendingStart(owner, "../wrong"));
    await assert.rejects(api.hostedCancelPendingStart("other@example.invalid", uid(10)));
    await assert.rejects(api.hostedCancelPendingStart(owner, "../wrong"));
    assert.deepEqual(await api.hostedCancelPendingStart(owner, uid(10)), { cleared: true, run: null });
    assert.deepEqual(await api.hostedCancelPendingStart(owner, uid(10)), { cleared: false, run });
    await assert.rejects(api.hostedCancelPendingStart(owner, uid(10)));
    await assert.rejects(api.hostedCancelPendingStart(owner, uid(10)));
    await assert.rejects(api.hostedPendingStart(owner));
    assert.deepEqual(messages, [
      ...Array(4).fill(["POST", `/api/runs/with-ai/pending-start/${uid(10)}/cancel`]),
      ["GET", "/api/runs/with-ai/pending-start"],
    ]);
  } finally {
    bindAccount("");
  }
});
