import assert from "node:assert/strict";
import { test } from "node:test";
import { aiSettingsRoute } from "./settingsRoute.ts";

const pending = { isPending: true, isError: false };
const off = { capabilities: { configuration: false, key_write: false, runtime: false }, catalog: [], settings: null };
const on = {
  capabilities: { configuration: true, key_write: true, runtime: false },
  catalog: [],
  settings: { settings_revision: 0, connections: [], presets: [], bindings: [] },
};
const settled = { isPending: false, isError: false };
const hidden = { detail: false, showLink: false };

test("the direct AI tab stays in detail mode on first load and error, without advertising the link", () => {
  const error = { isPending: false, isError: true };
  for (const result of [pending, error, { ...error, data: on }]) {
    assert.deepEqual(aiSettingsRoute(true, result), { detail: true, showLink: false });
    assert.deepEqual(aiSettingsRoute(false, result), hidden);
  }
  assert.deepEqual(aiSettingsRoute(true, { ...settled, data: off }), hidden);
  assert.deepEqual(aiSettingsRoute(true, { ...settled, data: on }), { detail: true, showLink: true });
  assert.deepEqual(aiSettingsRoute(false, { ...settled, data: on }), { detail: false, showLink: true });
});

test("missing key exposes only a recovery window for a workspace with live settings", () => {
  const missing = { ...on, capabilities: { ...on.capabilities, key_write: false } };
  assert.deepEqual(aiSettingsRoute(true, { ...settled, data: missing }), hidden);
  const archived = { ...missing, settings: { ...missing.settings, connections: [{ deleted: true }] } };
  assert.deepEqual(aiSettingsRoute(true, { ...settled, data: archived }), hidden);
  const recover = { ...missing, settings: { ...missing.settings, presets: [{ deleted: false }] } };
  assert.deepEqual(aiSettingsRoute(true, { ...settled, data: recover }), { detail: true, showLink: true });
});
