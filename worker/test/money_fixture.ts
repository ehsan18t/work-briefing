// Local Money Worker/SQLite fixture; application code never contacts a provider.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import type { AiProtocol, AiProvider, AiStage } from "../../shared/ai.ts";
import type { Settings } from "../../shared/types.ts";
import { providerCatalog } from "../src/ai_providers.ts";
import { AiSettingsStore } from "../src/ai_settings.ts";
import { b64url, sha256 } from "../src/crypto.ts";
import { Db, DbError, type Row, type Stmt } from "../src/db.ts";
import worker from "../src/index.ts";
import { migrations } from "../src/migrations.gen.ts";
import { DEFAULTS } from "../src/settings.ts";

export function workspace(
  seedV12?: (db: DatabaseSync) => void,
  currency?: { seedV13?: ((db: DatabaseSync) => void) | undefined; throughVersion?: number },
): { db: Db; sql: DatabaseSync; settings: Settings } {
  const sql = new DatabaseSync(":memory:");
  const settings: Settings = {
    ...structuredClone(DEFAULTS),
    user: { ...DEFAULTS.user, timezone: "Asia/Dhaka" },
    money: {
      currency: "BDT",
      default_monthly_savings_minor: 1_000_000, // 10,000 BDT
      early_salary_day: 18,
      cycle_start_day: 1,
    },
  };
  for (const m of migrations.workspace) {
    if (currency?.throughVersion !== undefined && m.version > currency.throughVersion) continue;
    if (m.version === 13) seedV12?.(sql);
    if (m.version === 14) currency?.seedV13?.(sql);
    for (const s of m.statements) sql.exec(s);
    if (m.version === 2) {
      sql
        .prepare("INSERT INTO settings (id, version, data_json, updated_at) VALUES (1, 1, ?, '2026-12-01T00:00:00Z')")
        .run(JSON.stringify(settings));
    }
  }
  const runStmt = (q: string, args: readonly unknown[] = []): Row[] => {
    const stmt = sql.prepare(q);
    if (stmt.columns().length) return stmt.all(...(args as (string | number | null)[])) as Row[];
    stmt.run(...(args as (string | number | null)[]));
    return [];
  };
  const db = {
    all: async (q: string, args?: readonly unknown[]) => {
      await Promise.resolve();
      return runStmt(q, args);
    },
    one: async (q: string, args?: readonly unknown[]) => {
      await Promise.resolve();
      return runStmt(q, args)[0];
    },
    run: async (q: string, args?: readonly unknown[]) => {
      await Promise.resolve();
      runStmt(q, args);
    },
    many: async (stmts: readonly Stmt[]) => {
      await Promise.resolve();
      return stmts.map((s) => runStmt(s.sql, s.args));
    },
    tx: async (stmts: readonly Stmt[], guard?: Stmt, mode?: "write" | "read") => {
      await Promise.resolve();
      sql.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
      try {
        if (guard) {
          const check = runStmt(`SELECT CASE WHEN (${guard.sql}) THEN 1 ELSE 0 END AS ok`, guard.args);
          if (!check[0]?.ok) throw new DbError("guard failed", true);
        }
        const out = stmts.map((s) => runStmt(s.sql, s.args));
        sql.exec("COMMIT");
        return out;
      } catch (err) {
        sql.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as Db;

  return { db, sql, settings };
}

export async function moneyWorker(t: Pick<TestContext, "mock">, db: Db, sql: DatabaseSync) {
  // Exercise the real HTTP routing, session/key lookup, CSRF and tools/call dispatch.
  // The two disjoint schemas share one local SQLite fixture; no outbound fetch is allowed.
  for (const m of migrations.control) for (const statement of m.statements) sql.exec(statement);
  t.mock.method(Db.prototype, "many", db.many);
  t.mock.method(Db.prototype, "tx", (stmts: readonly Stmt[], guard?: Stmt, mode?: "write" | "read") =>
    db.tx(stmts, guard, mode),
  );
  t.mock.method(globalThis, "fetch", () => {
    throw Error("Unexpected outbound request");
  });
  const session = crypto.randomUUID();
  const key = `wbb_${crypto.randomUUID()}`;
  sql
    .prepare(
      "INSERT INTO users(id,email,name,db_name,db_url,created_at,bot_key_hash) VALUES('owner','owner@example.invalid','Fixture','local','https://workspace.invalid','now',?)",
    )
    .run(await sha256(key));
  sql
    .prepare("INSERT INTO sessions(hash,user_id,created_at,expires_at) VALUES(?,'owner','now','9999-01-01')")
    .run(await sha256(session));
  const env = { CONTROL_DB_URL: "https://control.invalid", TURSO_GROUP_TOKEN: "fixture" } as Env;
  const request = (req: Request) => worker.fetch(req, env, {} as ExecutionContext);
  function rest(method: string, path: string, data?: object) {
    const req = new Request(`https://app.invalid/api/money/${path}`, {
      method,
      headers: { Cookie: `wb_session=${session}`, "Content-Type": "application/json", "X-Requested-With": "briefing" },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    return request(req);
  }
  async function api(method: string, path: string, data?: object) {
    const res = await rest(method, path, data);
    assert.ok(res.ok, await res.clone().text());
    return res.json();
  }
  async function mcp(method: string, params: object) {
    const req = new Request("https://app.invalid/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    assert.equal(res.status, 200);
    return (await res.json()).result;
  }
  async function rpc(name: string, args: object) {
    const result = await mcp("tools/call", { name, arguments: args });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    return result.structuredContent;
  }
  return { rest, api, mcp, rpc, request, session };
}

export function geminiReply(payload: unknown): Response {
  return Response.json({
    candidates: [
      {
        finishReason: "STOP",
        content: { role: "model", parts: [{ text: JSON.stringify(payload) }] },
      },
    ],
  });
}

export async function seedAiPreset(
  db: Db,
  env: Env,
  options?: {
    userId?: string;
    name?: string;
    provider?: AiProvider;
    protocol?: AiProtocol;
    model?: string;
    key?: string;
    account_id?: string | null;
    context?: "interactive" | "morning";
    stage?: AiStage;
  },
) {
  const secretKey = env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY || b64url(crypto.getRandomValues(new Uint8Array(32)));
  env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY = secretKey;
  const store = new AiSettingsStore(db, options?.userId ?? "owner", {
    catalog: providerCatalog(),
    key: { version: 1, secret: secretKey },
  });
  const conn = await store.createConnection({
    name: options?.name ?? "Fixture AI",
    provider: options?.provider ?? "gemini",
    protocol: options?.protocol ?? "generate_content",
    model: options?.model ?? "gemini-helium",
    account_id: options?.account_id ?? null,
    enabled: true,
    key: options?.key ?? "fixture-provider-key",
  });
  const preset = await store.createPreset({
    name: "Fixture Preset",
    connection_ids: [conn.id],
  });
  await store.setBindings(options?.context ?? "interactive", [
    { stage: options?.stage ?? "task_note_extraction", preset_id: preset.id, expected_revision: 0 },
  ]);
  return { conn, preset };
}
