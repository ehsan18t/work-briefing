// A small client for Turso's HTTP protocol (Hrana over HTTP, /v2/pipeline).
// The Python job uses the same protocol in jobs/hrana.py.

export type Value = string | number | null;
export type Row = Record<string, Value>;
export type Stmt = { sql: string; args?: readonly Value[] };

type Cell =
  | { type: "null" }
  | { type: "integer"; value: string }
  | { type: "float"; value: number }
  | { type: "text"; value: string }
  | { type: "blob"; base64: string };

type ExecResult = { cols: { name: string | null }[]; rows: Cell[][]; affected_row_count: number };
type StreamResult =
  | { type: "ok"; response: { type: "execute"; result: ExecResult } }
  | {
      type: "ok";
      response: {
        type: "batch";
        result: { step_results: (ExecResult | null)[]; step_errors: ({ message: string } | null)[] };
      };
    }
  | { type: "error"; error: { message: string; code?: string } };

// Raises "integer overflow" when the condition is false, which aborts a guarded batch.
const FAIL_UNLESS = (cond: string) => `SELECT CASE WHEN (${cond}) THEN 1 ELSE abs(-9223372036854775808) END`;

export class DbError extends Error {
  readonly guard: boolean;

  constructor(message: string, guard = false) {
    super(message);
    this.guard = guard;
  }
}

function encode(v: Value): Cell {
  if (v === null) return { type: "null" };
  if (typeof v === "number") {
    return Number.isInteger(v) ? { type: "integer", value: String(v) } : { type: "float", value: v };
  }
  return { type: "text", value: v };
}

function decode(c: Cell): Value {
  switch (c.type) {
    case "null":
      return null;
    case "integer":
      return Number(c.value);
    case "float":
      return c.value;
    case "text":
      return c.value;
    case "blob":
      return c.base64;
  }
}

function rows(r: ExecResult | null): Row[] {
  if (!r) return [];
  const names = r.cols.map((c) => c.name ?? "");
  return r.rows.map((row) => {
    const out: Row = {};
    row.forEach((cell, i) => {
      out[names[i] ?? String(i)] = decode(cell);
    });
    return out;
  });
}

export function httpUrl(url: string): string {
  const u = url.trim().replace(/\/+$/, "");
  return u.startsWith("libsql://") ? `https://${u.slice("libsql://".length)}` : u;
}

export class Db {
  private readonly endpoint: string;
  private readonly token: string;

  constructor(url: string, token: string) {
    this.endpoint = `${httpUrl(url)}/v2/pipeline`;
    this.token = token;
  }

  private async post(requests: unknown[]): Promise<StreamResult[]> {
    const res = await fetch(this.endpoint, {
      method: "POST",
      redirect: "error", // A database redirect must never forward a statement or bearer.
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ requests: [...requests, { type: "close" }] }),
    });
    if (!res.ok) throw new DbError(`database HTTP ${res.status}`);
    const body = (await res.json()) as { results: StreamResult[] };
    return body.results.slice(0, requests.length);
  }

  async all(sql: string, args: readonly Value[] = []): Promise<Row[]> {
    const [first] = await this.many([{ sql, args }]);
    return first ?? [];
  }

  async one(sql: string, args: readonly Value[] = []): Promise<Row | undefined> {
    return (await this.all(sql, args))[0];
  }

  async run(sql: string, args: readonly Value[] = []): Promise<void> {
    await this.many([{ sql, args }]);
  }

  /** Statements in order, without a transaction. Any error throws. */
  async many(stmts: readonly Stmt[]): Promise<Row[][]> {
    const results = await this.post(
      stmts.map((s) => ({ type: "execute", stmt: { sql: s.sql, args: (s.args ?? []).map(encode) } })),
    );
    return results.map((r) => {
      if (r.type === "error") throw new DbError(r.error.message);
      if (r.response.type !== "execute") throw new DbError("unexpected response");
      return rows(r.response.result);
    });
  }

  /** All statements or none. With a guard, the batch aborts unless the condition holds. */
  async tx(stmts: readonly Stmt[], guard?: Stmt, mode: "write" | "read" = "write"): Promise<Row[][]> {
    const body = guard ? [{ sql: FAIL_UNLESS(guard.sql), args: guard.args ?? [] }, ...stmts] : [...stmts];
    const steps: unknown[] = [{ stmt: { sql: mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE" } }];
    for (const s of body) {
      steps.push({
        stmt: { sql: s.sql, args: (s.args ?? []).map(encode) },
        condition: { type: "ok", step: steps.length - 1 },
      });
    }
    const last = steps.length - 1;
    steps.push({ stmt: { sql: "COMMIT" }, condition: { type: "ok", step: last } });
    steps.push({ stmt: { sql: "ROLLBACK" }, condition: { type: "not", cond: { type: "ok", step: last + 1 } } });
    const [res] = await this.post([{ type: "batch", batch: { steps } }]);
    if (!res || res.type === "error") throw new DbError(res?.type === "error" ? res.error.message : "no result");
    if (res.response.type !== "batch") throw new DbError("unexpected response");
    const { step_results, step_errors } = res.response.result;
    const failed = step_errors.findIndex((e) => e);
    if (failed >= 0) {
      if (guard && failed === 1) throw new DbError("guard failed", true);
      throw new DbError(step_errors[failed]?.message ?? "batch failed");
    }
    const offset = guard ? 2 : 1;
    return step_results.slice(offset, offset + stmts.length).map(rows);
  }
}

export function str(v: Value | undefined): string {
  return v === null || v === undefined ? "" : String(v);
}

export function num(v: Value | undefined): number {
  return typeof v === "number" ? v : Number(v ?? 0);
}
