import assert from "node:assert/strict";
import test from "node:test";
import {
  connectionDisplayName,
  connectionMeta,
  connectionTitle,
  moveConnection,
  supportedCatalog,
  validLabel,
} from "./editorOptions.ts";

test("only exact catalog provider/protocol combinations are offered", () => {
  const eligible = { provider: "opencode_console", model: "fixture-m", protocol: "chat_completions" };
  assert.deepEqual(
    supportedCatalog([
      eligible,
      { ...eligible, model: "" },
      { ...eligible, protocol: "responses" },
      { ...eligible, provider: "unknown" },
    ]),
    [eligible],
  );
  assert.deepEqual(supportedCatalog([]), []);
});

test("equal names, providers, models and protocols still identify distinct connections", () => {
  const first = {
    id: "a",
    name: "Team",
    provider: "gemini",
    protocol: "generate_content",
    model: "fixture-m",
    key_set: true,
    enabled: true,
    deleted: false,
  };
  const second = { ...first, id: "b" };
  assert.notEqual(connectionTitle(first, [first, second]), connectionTitle(second, [first, second]));
  assert.notEqual(connectionDisplayName(first, [first, second]), connectionDisplayName(second, [first, second]));
  assert.equal(connectionDisplayName(first, [first]), "Team");
  assert.equal(connectionMeta(first), "Google Gemini · fixture-m · Generate Content");
  assert.equal(
    connectionMeta({ provider: "opencode_console", model: "deepseek-v4.1-flash", protocol: "chat_completions" }),
    "OpenCode Console (metered, not Go) · deepseek-v4.1-flash",
  );
  assert.match(connectionTitle({ ...first, enabled: false }, [first]), /disabled/);
  assert.match(connectionTitle({ ...first, key_set: false }, [first]), /no key set/);
});

test("ordering moves immutable IDs a single position without mutating or choosing other routes", () => {
  const ids = Object.freeze(["gamma", "alpha", "beta"]);
  assert.deepEqual(moveConnection(ids, "beta", -1), ["gamma", "beta", "alpha"]);
  assert.deepEqual(moveConnection(ids, "gamma", 1), ["alpha", "gamma", "beta"]);
  assert.deepEqual(moveConnection(ids, "gamma", -1), ids);
  assert.deepEqual(moveConnection(ids, "unknown", 1), ids);
  assert.deepEqual(moveConnection([], "a", 1), []);
});

test("display labels match control-plane rules", () => {
  assert.equal(validLabel("  Work project  "), true);
  for (const bad of ["   ", "x".repeat(81), "conf\u200buse", "tab\tname"]) assert.equal(validLabel(bad), false);
});
