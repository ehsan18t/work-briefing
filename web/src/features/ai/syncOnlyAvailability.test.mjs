import assert from "node:assert/strict";
import { test } from "node:test";
import { showSyncOnlyShortcut } from "./syncOnlyAvailability.ts";

const pending = { isPending: true, isError: false };
const off = { capabilities: { configuration: false, key_write: false, runtime: false }, catalog: [], settings: null };
const on = {
  capabilities: { configuration: true, key_write: true, runtime: false },
  catalog: [],
  settings: { settings_revision: 0, connections: [], presets: [], bindings: [] },
};
const settled = { isPending: false, isError: false };
test("Settings discovery does not enable the Today shortcut without its existing capability gate", () => {
  const error = { isError: true, isPending: false };
  for (const result of [pending, error, { ...error, data: on }, { ...settled, data: off }])
    assert.equal(showSyncOnlyShortcut(result), false);
  assert.equal(showSyncOnlyShortcut({ ...settled, data: on }), true);
  const missing = { ...on, capabilities: { ...on.capabilities, key_write: false } };
  assert.equal(showSyncOnlyShortcut({ ...settled, data: missing }), false);
  const archived = { ...missing, settings: { ...missing.settings, connections: [{ deleted: true }] } };
  assert.equal(showSyncOnlyShortcut({ ...settled, data: archived }), false);
  const recover = { ...missing, settings: { ...missing.settings, presets: [{ deleted: false }] } };
  assert.equal(showSyncOnlyShortcut({ ...settled, data: recover }), true);
});
