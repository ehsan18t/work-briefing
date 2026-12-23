// Pipe-only test fixture. No server, real credentials, deployment config or external requests.
import { createInterface } from "node:readline";
import { mock } from "node:test";
import { b64url } from "../../worker/src/crypto.ts";
import worker from "../../worker/src/index.ts";
import { moneyWorker, workspace } from "../../worker/test/money_fixture.ts";

const { db, sql } = workspace();
const { session } = await moneyWorker({ mock }, db, sql);
const key = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const env = {
  APP_URL: "https://app.invalid",
  UPSTREAM_REPO: "example/test",
  CONTROL_DB_URL: "https://control.invalid",
  TURSO_GROUP_TOKEN: "fixture",
  APP_KEY: key(),
};
const settingsKey = key();
console.log(JSON.stringify({ session }));
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.state) {
    delete env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY;
    delete env.AI_SETTINGS_KEY_V1;
    if (m.state === "key-present") env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY = settingsKey;
    else if (m.state === "old-binding-only") env.AI_SETTINGS_KEY_V1 = settingsKey;
    else if (m.state !== "key-missing") throw new Error("Unexpected fixture state");
    console.log("{}");
    continue;
  }
  const response = await worker.fetch(
    new Request(m.url, { method: m.method, headers: m.headers, ...(m.body ? { body: m.body } : {}) }),
    env,
    {},
  );
  console.log(JSON.stringify({ status: response.status, body: await response.text() }));
}
sql.close();
