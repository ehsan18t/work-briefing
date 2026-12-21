import assert from "node:assert/strict";
import { test } from "node:test";
import { api, bindAccount } from "../../api.ts";
import { assertStatus } from "./hosted/guards.ts";
import { normalizeTranscriptSource } from "./hosted/transcriptSource.ts";

const owner = "owner@example.invalid";
const source = "Doc_1-Z";
const url = "https://docs.google.com/document/d/Doc_1-Z/edit";
test("only an exact Docs ID or literal edit URL normalizes locally", () => {
  for (const raw of [source, url]) assert.equal(normalizeTranscriptSource(raw), source);
  assert.equal(normalizeTranscriptSource("A".repeat(200)), "A".repeat(200));
  for (const raw of [
    "",
    "A".repeat(201),
    ` ${source}`,
    `${source}\n`,
    `${url}\n`,
    `${url}?usp=sharing`,
    `${url}#heading`,
    url.replace("/edit", "/edit/"),
    url.replace("/edit", "/view"),
    url.replace("https:", "http:"),
    url.replace("docs.google.com", "docs.google.com.evil.invalid"),
    url.replace("docs.google.com", "docs.google.com@evil.invalid"),
    url.replace(source, `../${source}`),
    url.replace(source, "%44oc_1-Z"),
    url.replace("/document/d/", "/document/u/0/d/"),
  ])
    assert.equal(normalizeTranscriptSource(raw), null, raw);
});

test("transcript verification status is additive and never inferred", () => {
  const base = {
    v: 1,
    stage: "transcript_extraction",
    enrolled: true,
    runtime: "paused",
    reason: "unverified",
    repository: null,
    release_tag: null,
    release_sha: null,
  };
  assert.equal(assertStatus(base).transcript_verification, undefined);
  assert.equal(assertStatus({ ...base, transcript_verification: false }).transcript_verification, false);
  assert.equal(assertStatus({ ...base, transcript_verification: true }).transcript_verification, true);
  assert.throws(() => assertStatus({ ...base, transcript_verification: "true" }));
});

test("exact id, owner, headers and response; failures never retry or redirect", async (t) => {
  bindAccount(owner);
  const replies = [
    Response.json({ status: "verified" }),
    Response.json({ status: "not_verifiable" }),
    Response.json({ status: "verified", source: "not a minimal receipt" }),
    Response.json({ status: "maybe" }),
    new Response("", { status: 503 }),
    null,
  ];
  let calls = 0;
  t.mock.method(globalThis, "fetch", (path, init) => {
    calls++;
    assert.equal(path, "/api/ai/transcripts/verify");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.headers["X-Requested-With"], "briefing");
    assert.equal(init.headers["X-Briefing-Account"], owner);
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.equal(init.body, JSON.stringify({ source_id: source }));
    const next = replies.shift();
    if (!next) throw Error("internal upstream detail");
    return next;
  });
  try {
    for (const bad of [url, "", `${source}\n`, "../wrong"])
      await assert.rejects(api.hostedVerifyTranscript(owner, bad));
    await assert.rejects(api.hostedVerifyTranscript("someone-else@example.invalid", source));
    assert.equal(calls, 0);
    assert.equal(await api.hostedVerifyTranscript(owner, source), "verified");
    assert.equal(await api.hostedVerifyTranscript(owner, source), "not_verifiable");
    for (let i = 0; i < 4; i++) await assert.rejects(api.hostedVerifyTranscript(owner, source));
    assert.equal(calls, 6);
  } finally {
    bindAccount("");
  }
});
