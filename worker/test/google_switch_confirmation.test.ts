import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { handleAuth } from "../src/auth.ts";
import { b64url } from "../src/crypto.ts";
import { Db } from "../src/db.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function fixture(t: TestContext) {
  const { db, sql, settings } = workspace();
  t.after(() => sql.close());
  settings.calendar.enabled = true;
  sql.prepare("UPDATE settings SET data_json=?").run(JSON.stringify(settings));
  sql.exec(`UPDATE google_connection SET email='a@example.invalid', generation=1;
    INSERT INTO sync_state VALUES ('last_sync_drive','kept');
    INSERT INTO meta VALUES ('snapshot_write_token','old');`);
  const { session } = await moneyWorker(t, db, sql);
  const env = {
    APP_KEY: b64url(new Uint8Array(32)),
    GOOGLE_CLIENT_ID: "fixture",
    APP_URL: "https://app.invalid",
    CONTROL_DB_URL: "https://control.invalid",
  } as Env;
  let selected = { sub: "b", email: "b@example.invalid" };
  t.mock.method(globalThis, "fetch", async () => {
    const claims = { ...selected, aud: "fixture", iss: "accounts.google.com", email_verified: true };
    return Response.json({
      id_token: `fixture.${b64url(new TextEncoder().encode(JSON.stringify(claims)))}.fixture`,
      refresh_token: "offline",
    });
  });
  function send(path: string, cookie = "") {
    const url = new URL(path, env.APP_URL);
    return handleAuth(new Request(url, { headers: { Cookie: `wb_session=${session}; ${cookie}` } }), env, url);
  }
  const cookie = (res: Response) => res.headers.get("set-cookie")?.split(";")[0] ?? "";
  const start = () => send("/auth/google/start?mode=connect");
  function finish(res: Response, name = "b", sub = name) {
    assert.equal(res.status, 302);
    selected = { sub, email: `${name}@example.invalid` };
    const state = new URL(res.headers.get("location") ?? "").searchParams.get("state");
    return send(`/auth/google/callback?state=${state}&code=fixture`, cookie(res));
  }
  async function prompt(res?: Response) {
    const page = res ?? (await finish(await start()));
    assert.equal(page.status, 409);
    const link = (await page.text()).match(/href="([^"]*switch=[^"]+)"/)?.[1]?.replace("&amp;", "&");
    assert.ok(link);
    assert.match(link, /^\/auth\/google\/start\?mode=connect&switch=sw_[\w-]+$/);
    return { link, cookie: cookie(page) };
  }
  const confirm = (p: { link: string; cookie: string }) => send(p.link, p.cookie);
  const snapshot = () => ({
    account: sql.prepare("SELECT email,generation FROM google_connection").get(),
    epoch: sql.prepare("SELECT value FROM sync_state WHERE key='calendar_epoch'").get()?.value,
    receipt: sql.prepare("SELECT value FROM meta WHERE key='snapshot_write_token'").get()?.value,
    cursor: sql.prepare("SELECT value FROM sync_state WHERE key='last_sync_drive'").get()?.value,
  });
  return { sql, start, finish, prompt, confirm, snapshot };
}

test("only the displayed selection switches; a reconnect keeps its calendar and snapshot receipts", async (t) => {
  const f = await fixture(t);
  const before = f.snapshot();
  const prompt = await f.prompt();
  assert.deepEqual(f.snapshot(), before);
  const saved = await f.finish(await f.confirm(prompt));
  assert.match(saved.headers.get("location") ?? "", /switched=1/);
  const switched = f.snapshot();
  assert.equal(switched.account?.email, "b@example.invalid");
  assert.equal(switched.account?.generation, 2);
  assert.ok(switched.epoch);
  assert.notEqual(switched.receipt, "old");
  assert.equal(switched.cursor, undefined);
  assert.equal((await f.finish(await f.start())).status, 302);
  assert.equal(f.snapshot().epoch, switched.epoch);
  assert.equal(f.snapshot().receipt, switched.receipt);
  assert.equal(f.snapshot().account?.generation, 3);
});

for (const [email, sub] of [
  ["c", "b"],
  ["b", "c"],
  ["c", "c"],
] as const) {
  test(`changed selection (${email}, ${sub}) needs its own confirmation`, async (t) => {
    const f = await fixture(t);
    const before = f.snapshot();
    const next = await f.prompt(await f.finish(await f.confirm(await f.prompt()), email, sub));
    assert.deepEqual(f.snapshot(), before);
    assert.equal((await f.finish(await f.confirm(next), email, sub)).status, 302);
  });
}

test("a newer confirmation cookie never authorizes the older tab's link or another workspace", async (t) => {
  const f = await fixture(t);
  const before = f.snapshot();
  const first = await f.prompt();
  const second = await f.prompt(await f.finish(await f.start(), "c"));
  assert.equal((await f.confirm({ ...first, cookie: second.cookie })).status, 400);
  f.sql.exec("UPDATE users SET db_url='https://other.invalid'");
  assert.equal((await f.confirm(second)).status, 400);
  assert.deepEqual(f.snapshot(), before);
});

test("the original page expires even during a fresh consent flow", async (t) => {
  const f = await fixture(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const before = f.snapshot();
  const p = await f.prompt();
  t.mock.timers.tick(500000);
  const flow = await f.confirm(p);
  t.mock.timers.tick(100001);
  assert.equal((await f.confirm(p)).status, 400);
  await f.prompt(await f.finish(flow));
  assert.deepEqual(f.snapshot(), before);
});

test("only the first of two approved flows for a generation can save", async (t) => {
  const f = await fixture(t);
  const first = await f.confirm(await f.prompt());
  const second = await f.confirm(await f.prompt(await f.finish(await f.start(), "c")));
  assert.equal((await f.finish(first)).status, 302);
  const saved = f.snapshot();
  await f.prompt(await f.finish(second, "c"));
  assert.deepEqual(f.snapshot(), saved);
});

test("a newer generation immediately before save preserves the entire connection and sync state", async (t) => {
  const f = await fixture(t);
  const flow = await f.confirm(await f.prompt());
  const before = f.snapshot();
  const tx = Db.prototype.tx;
  t.mock.method(Db.prototype, "tx", function (this: Db, ...args: Parameters<Db["tx"]>) {
    f.sql.exec("UPDATE google_connection SET generation=generation+1");
    return tx.apply(this, args);
  });
  await f.prompt(await f.finish(flow));
  assert.ok(before.account);
  before.account.generation = 2;
  assert.deepEqual(f.snapshot(), before);
});
