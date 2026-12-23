import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { AI_STAGES } from "../../shared/ai.ts";
import type { JobAiRoutesResponse } from "../src/ai_job_routes.ts";
import { b64url, sha256 } from "../src/crypto.ts";
import worker from "../src/index.ts";
import { moneyWorker, workspace } from "./money_fixture.ts";

async function fixture(t: TestContext) {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  const { session } = await moneyWorker(t, db, sql);
  const jobKey = "wbj_fixture_alice_job_key";
  sql.prepare("UPDATE users SET job_key_hash = ? WHERE id = 'owner'").run(await sha256(jobKey));
  const bobJobKey = "wbj_fixture_bob_job_key";
  sql
    .prepare(
      "INSERT INTO users(id,email,db_name,db_url,job_key_hash,created_at) VALUES('bob','bob@example.invalid','local-b','https://workspace.invalid',?,'now')",
    )
    .run(await sha256(bobJobKey));

  const aiKey = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const env = {
    CONTROL_DB_URL: "https://control.invalid",
    TURSO_GROUP_TOKEN: "fixture",
    APP_KEY: b64url(crypto.getRandomValues(new Uint8Array(32))),
    PROVIDER_CREDENTIALS_ENCRYPTION_KEY: aiKey,
  } as Env;

  const ui = async (method: string, path: string, data?: unknown) => {
    const res = await worker.fetch(
      new Request(`https://app.invalid/api/ai/${path}`, {
        method,
        headers: {
          Cookie: `wb_session=${session}`,
          "Content-Type": "application/json",
          "X-Requested-With": "briefing",
        },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      }),
      env,
      {} as ExecutionContext,
    );
    assert.ok(res.ok, await res.clone().text());
    return res.json();
  };

  const job = (data: unknown = {}, key = jobKey) =>
    worker.fetch(
      new Request("https://app.invalid/api/job/ai-routes", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(data),
      }),
      env,
      {} as ExecutionContext,
    );

  return { env, aiKey, ui, job, jobKey, bobJobKey };
}

test("job ai-routes requires a valid job key and returns null stages when unassigned", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.job({}, "wbj_wrong")).status, 401);
  assert.equal((await f.job({ context: "mcp" })).status, 400);

  // Even without the encryption key, an unassigned workspace succeeds cleanly with null stages.
  Reflect.deleteProperty(f.env, "PROVIDER_CREDENTIALS_ENCRYPTION_KEY");
  const res = await f.job({ context: "interactive" });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Cache-Control") ?? "", /no-store/);
  assert.deepEqual(await res.json(), {
    context: "interactive",
    stages: { transcript_extraction: null, task_note_extraction: null, evidence_review: null },
  });
});

test("job ai-routes resolves ordered decrypted routes, skips disabled connections, and isolates tenants", async (t) => {
  const f = await fixture(t);
  const openCode = (await f.ui("POST", "connections", {
    draft: {
      name: "OpenCode",
      provider: "opencode_console",
      model: "deepseek-v4.1-flash",
      protocol: "chat_completions",
      account_id: null,
      enabled: true,
      key: "oc-secret-key",
    },
  })) as { id: string; revision: number };
  const disabledConn = (await f.ui("POST", "connections", {
    draft: {
      name: "Paused DeepSeek",
      provider: "deepseek",
      model: "deepseek-flash",
      protocol: "chat_completions",
      account_id: null,
      enabled: false,
      key: "ds-secret-key",
    },
  })) as { id: string; revision: number };
  const gemini = (await f.ui("POST", "connections", {
    draft: {
      name: "Work Gemini",
      provider: "gemini",
      model: "gemini-helium",
      protocol: "generate_content",
      account_id: null,
      enabled: true,
      key: "gem-secret-key",
    },
  })) as { id: string; revision: number };

  const preset = (await f.ui("POST", "presets", {
    draft: { name: "Daily Briefing", connection_ids: [openCode.id, disabledConn.id, gemini.id] },
  })) as { id: string; revision: number };

  await f.ui("PUT", "bindings/interactive", {
    changes: AI_STAGES.map((stage) => ({ stage, preset_id: preset.id, expected_revision: 0 })),
  });

  // Interactive context resolves OpenCode then Work Gemini (skipping disabled Paused DeepSeek).
  const res = await f.job({ context: "interactive" });
  assert.equal(res.status, 200);
  const body = (await res.json()) as JobAiRoutesResponse;
  assert.equal(body.context, "interactive");
  for (const stage of AI_STAGES) {
    assert.equal(body.stages[stage]?.preset_name, "Daily Briefing");
    assert.deepEqual(
      body.stages[stage]?.routes.map((r) => [r.name, r.provider, r.model, r.api_key]),
      [
        ["OpenCode", "opencode_console", "deepseek-v4.1-flash", "oc-secret-key"],
        ["Work Gemini", "gemini", "gemini-helium", "gem-secret-key"],
      ],
    );
  }

  // Morning context is still unassigned.
  const morning = (await (await f.job({ context: "morning" })).json()) as JobAiRoutesResponse;
  assert.deepEqual(morning.stages, {
    transcript_extraction: null,
    task_note_extraction: null,
    evidence_review: null,
  });

  // Tenant isolation: Bob never sees Alice's preset or credentials.
  const bob = (await (await f.job({ context: "interactive" }, f.bobJobKey)).json()) as JobAiRoutesResponse;
  assert.deepEqual(bob.stages, {
    transcript_extraction: null,
    task_note_extraction: null,
    evidence_review: null,
  });

  // Missing encryption key with a bound preset returns 503.
  Reflect.deleteProperty(f.env, "PROVIDER_CREDENTIALS_ENCRYPTION_KEY");
  const missingKey = await f.job({ context: "interactive" });
  assert.equal(missingKey.status, 503);
});

test("Telegram AI capture routes strictly through assigned preset (OpenCode) with zero Gemini fallback", async (t) => {
  const { db, sql } = workspace();
  t.after(() => sql.close());
  const { session } = await moneyWorker(t, db, sql);
  sql
    .prepare("INSERT INTO telegram_links(chat_id,user_id,telegram_user_id,linked_at) VALUES('18','owner','18','now')")
    .run();

  const env = {
    CONTROL_DB_URL: "https://control.invalid",
    TURSO_GROUP_TOKEN: "fixture",
    TELEGRAM_BOT_TOKEN: "fixture",
    TELEGRAM_WEBHOOK_SECRET: "fixture",
    APP_KEY: b64url(crypto.getRandomValues(new Uint8Array(32))),
    PROVIDER_CREDENTIALS_ENCRYPTION_KEY: b64url(crypto.getRandomValues(new Uint8Array(32))),
  } as Env;

  const sent: string[] = [];
  const providerCalls: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === "https://api.telegram.org/botfixture/sendMessage") {
      sent.push(JSON.parse(String(init.body)).text);
      return Response.json({ ok: true, result: { message_id: sent.length } });
    }
    if (url === "https://api.telegram.org/botfixture/getFile") {
      return Response.json({ ok: true, result: { file_path: "voice/note.ogg", file_size: 8 } });
    }
    if (url === "https://api.telegram.org/file/botfixture/voice/note.ogg") {
      return new Response(new Uint8Array([1, 2, 3, 4]));
    }
    if (url === "https://opencode.ai/inference/openai/v1/chat/completions") {
      const headers = new Headers(init.headers);
      providerCalls.push({
        url,
        auth: headers.get("Authorization"),
        body: JSON.parse(String(init.body)),
      });
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: JSON.stringify({ action: "add_task", scope: "work", title: "Verify OpenCode preset" }),
            },
          },
        ],
      });
    }
    throw new Error(`Unexpected outbound URL: ${url}`);
  });

  const sendUpdate = async (updateId: number, message: Record<string, unknown>) => {
    const pending: Promise<unknown>[] = [];
    const res = await worker.fetch(
      new Request("https://app.invalid/api/telegram/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "fixture", "Content-Type": "application/json" },
        body: JSON.stringify({
          update_id: updateId,
          message: {
            date: Math.floor(Date.now() / 1000),
            message_id: updateId,
            chat: { id: 18, type: "private" },
            from: { id: 18 },
            ...message,
          },
        }),
      }),
      env,
      { waitUntil: (p: Promise<unknown>) => pending.push(p) } as ExecutionContext,
    );
    await Promise.all(pending);
    assert.equal(res.status, 200);
  };

  // 1. No preset assigned -> clear notice, zero outbound AI calls.
  await sendUpdate(1, { text: "/ai Verify OpenCode preset" });
  assert.match(sent.at(-1) ?? "", /No AI preset is assigned/i);
  assert.equal(providerCalls.length, 0);

  // 2. Assign an OpenCode Console preset to Interactive -> Task and note extraction.
  const ui = async (method: string, path: string, data: unknown) => {
    const res = await worker.fetch(
      new Request(`https://app.invalid/api/ai/${path}`, {
        method,
        headers: {
          Cookie: `wb_session=${session}`,
          "Content-Type": "application/json",
          "X-Requested-With": "briefing",
        },
        body: JSON.stringify(data),
      }),
      env,
      {} as ExecutionContext,
    );
    assert.ok(res.ok, await res.clone().text());
    return res.json();
  };
  const conn = (await ui("POST", "connections", {
    draft: {
      name: "OpenCode",
      provider: "opencode_console",
      model: "deepseek-v4.1-flash",
      protocol: "chat_completions",
      account_id: null,
      enabled: true,
      key: "oc-tg-key",
    },
  })) as { id: string };
  const preset = (await ui("POST", "presets", {
    draft: { name: "Daily Briefing", connection_ids: [conn.id] },
  })) as { id: string };
  await ui("PUT", "bindings/interactive", {
    changes: [{ stage: "task_note_extraction", preset_id: preset.id, expected_revision: 0 }],
  });

  // 3. Text capture uses OpenCode Console directly with the decrypted key.
  await sendUpdate(2, { text: "/ai Verify OpenCode preset" });
  assert.equal(providerCalls.length, 1);
  assert.equal(providerCalls[0]?.auth, "Bearer oc-tg-key");
  assert.equal(providerCalls[0]?.body.model, "deepseek-v4.1-flash");
  assert.match(sent.at(-1) ?? "", /Added <b>Verify OpenCode preset<\/b>/);

  // 4. Voice note with only an OpenCode connection in preset reports clear multimodal message.
  await sendUpdate(3, { voice: { file_id: "voice-1" } });
  assert.match(sent.at(-1) ?? "", /need a Google Gemini connection in your assigned preset/i);
  assert.equal(providerCalls.length, 1);
});
