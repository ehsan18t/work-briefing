import assert from "node:assert/strict";
import { test } from "node:test";
import { api, bindAccount } from "../../api.ts";

// Exercise the same fetch helper and account guard used by the settings page, with only a local transport.
test("account-scoped web requests keep credential writes on the authenticated app and preserve the chosen order and revisions", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", (url, init) => {
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.headers["X-Briefing-Account"], "fixture@example.invalid");
    assert.equal(init.headers["X-Requested-With"], "briefing");
    assert(url.startsWith("/api/ai/"));
    assert(!url.includes("fixture-write-only"));
    seen.push([init.method, url, init.body ? JSON.parse(init.body) : null]);
    return Response.json({ id: "fixture-id", revision: 1 });
  });
  bindAccount("fixture@example.invalid");
  try {
    const draft = {
      name: "Fixture",
      provider: "opencode_console",
      protocol: "chat_completions",
      model: "deepseek-v4.1-flash",
      key: "fixture-write-only",
      account_id: null,
      enabled: false,
    };
    const order = { name: "My order", connection_ids: ["b", "a"] };
    const changes = [{ stage: "evidence_review", preset_id: "p", expected_revision: 2 }];
    await api.aiSettings();
    await api.createAiConnection(draft);
    await api.editAiConnection("a", 3, draft);
    await api.createAiPreset(order);
    await api.editAiPreset("p", 4, order);
    await api.setAiBindings("interactive", changes);
    await api.setAiConnectionEnabled("a", 3, false);
    await api.deleteAiSetting("presets", "p", 4, 9);
    assert.deepEqual(seen, [
      ["GET", "/api/ai/settings", null],
      ["POST", "/api/ai/connections", { draft }],
      ["PATCH", "/api/ai/connections/a", { expected_revision: 3, draft }],
      ["POST", "/api/ai/presets", { draft: order }],
      ["PATCH", "/api/ai/presets/p", { expected_revision: 4, draft: order }],
      ["PUT", "/api/ai/bindings/interactive", { changes }],
      ["POST", "/api/ai/connections/a/enabled", { expected_revision: 3, enabled: false }],
      ["DELETE", "/api/ai/presets/p", { expected_revision: 4, settings_revision: 9 }],
    ]);
  } finally {
    bindAccount("");
  }
});
