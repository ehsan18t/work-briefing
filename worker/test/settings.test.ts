import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS, googleScopes, SettingsError, validate } from "../src/settings.ts";

test("defaults are valid and unchanged", () => {
  assert.deepEqual(validate({}), DEFAULTS);
  assert.equal(DEFAULTS.llm.models.flash.id, "gemini-3.8-flash");
  assert.deepEqual(DEFAULTS.llm.models.flash.limits, { rpm: 5, tpm: 250_000, rpd: 20 });
  assert.deepEqual(DEFAULTS.llm.profiles.daily, { transcript: "flash-lite", briefing: "flash" });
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

test("timezone validation matches Python ZoneInfo", () => {
  for (const ok of ["Asia/Dhaka", "UTC", "GMT", "US/Eastern", "Etc/GMT-6"]) {
    assert.equal(validate({ user: { timezone: ok } }).user.timezone, ok);
  }
  for (const bad of ["+05:30", "PST", "asia/dhaka", "us/eastern", "etc/utc", "US/eastern", "Mars/Base"]) {
    assert.throws(() => validate({ user: { timezone: bad } }), SettingsError, bad);
  }
});

test("timezone aliases save a case-sensitive zone the runner can open", () => {
  for (const [alias, expected] of [
    ["Canada/EASTERN", "America/Toronto"],
    ["Australia/NSw", "Australia/Sydney"],
    ["Canada/Eastern", "America/Toronto"],
  ]) {
    const stored = { user: { timezone: alias } };
    const saved = validate(stored);
    assert.equal(saved.user.timezone, expected);
    assert.equal(validate(saved).user.timezone, expected);
    assert.equal(validate(stored, { dropUnknown: true }).user.timezone, expected);
  }
  for (const bad of ["Asia/DHAKA", "US/EASTERN", "Etc/Utc", "SystemV/EST5"]) {
    assert.throws(() => validate({ user: { timezone: bad } }), SettingsError, bad);
  }
});

test("dropUnknown strips obsolete keys on read while strict validate still rejects them", () => {
  const stored = {
    legacy_flag: true,
    user: { timezone: "Asia/Dhaka", old_field: "x" },
    projects: [{ name: "Core", shorthand: "CORE", legacy: 1 }],
  };
  assert.throws(() => validate(stored), SettingsError);
  const loaded = validate(stored, { dropUnknown: true });
  assert.equal(loaded.user.timezone, "Asia/Dhaka");
  assert.deepEqual(loaded.projects, [
    {
      name: "Core",
      shorthand: "CORE",
      keywords: [],
      chat_spaces: [],
      github_repos: [],
      jira_site: "",
      jira_email: "",
      jira_project_keys: [],
      jira_handed_off_statuses: [],
    },
  ]);
  // Saving the loaded settings passes strict validation and preserves custom values.
  assert.equal(validate(loaded).user.timezone, "Asia/Dhaka");
});

test("project-centric bindings validate repos, Jira sites and chat spaces", () => {
  const clean = validate({
    projects: [
      {
        name: "Alpha",
        shorthand: "ALP",
        keywords: ["Billing", "React"],
        chat_spaces: ["Alpha", "Alpha Engineers"],
        github_repos: ["acme/alpha-web"],
        jira_site: "https://alpha.atlassian.net",
        jira_email: "dev@example.com",
        jira_project_keys: ["ALP"],
        jira_handed_off_statuses: ["QA"],
      },
    ],
  });
  assert.equal(clean.projects[0]?.jira_site, "https://alpha.atlassian.net");
  assert.deepEqual(clean.projects[0]?.github_repos, ["acme/alpha-web"]);
  assert.throws(() => validate({ projects: [{ name: "Bad", github_repos: ["not-a-repo"] }] }), SettingsError);
  assert.throws(
    () => validate({ projects: [{ name: "Bad", jira_site: "http://insecure.atlassian.net" }] }),
    SettingsError,
  );
});
