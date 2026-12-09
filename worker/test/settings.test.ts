import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS, googleScopes, SettingsError, validate } from "../src/settings.ts";

test("defaults are valid and unchanged", () => {
  assert.deepEqual(validate({}), DEFAULTS);
});

test("the website rejects what the job rejects", () => {
  const models = structuredClone(DEFAULTS.llm.models);
  models["flash-lite"].chunk.input_tokens = 900_000;
  const bad: unknown[] = [
    { user: { ...DEFAULTS.user, timezone: "Mars/Base" } },
    { user: { nickname: "x" } },
    { ranking: { ...DEFAULTS.ranking, now_max: 0 } },
    { github: { ...DEFAULTS.github, repos: [{ repo: "not a repo", project: "" }] } },
    { llm: { ...DEFAULTS.llm, profile: "missing" } },
    { gmail: { ...DEFAULTS.gmail, enabled: "yes" } },
    { llm: { ...DEFAULTS.llm, models } },
  ];
  for (const b of bad) assert.throws(() => validate(b), SettingsError, JSON.stringify(b));
});

test("partial sections are filled from defaults", () => {
  const s = validate({ user: { name: "Ada", email: "ada@example.com" } });
  assert.equal(s.user.timezone, "UTC");
  assert.equal(s.user.name, "Ada");
});

test("Google scopes follow the enabled sources", () => {
  const s = validate({ gmail: { ...DEFAULTS.gmail, enabled: false } });
  const scopes = googleScopes(s);
  assert.ok(!scopes.includes("https://www.googleapis.com/auth/gmail.readonly"));
  assert.ok(scopes.includes("https://www.googleapis.com/auth/calendar.readonly"));
});
