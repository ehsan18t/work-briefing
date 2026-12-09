// Calls to the Worker. State changes carry X-Requested-With, which the Worker requires (CSRF).
import type { Brief, Me, Option, Runner, RunView, Settings, TaskDetail, TaskPatch, TaskView } from "../../shared/types";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: Record<string, unknown>;

  constructor(status: number, code: string, message: string, body: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

async function call<T>(method: string, path: string, data?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: { "X-Requested-With": "briefing" }, credentials: "same-origin" };
  if (data !== undefined) {
    init.body = JSON.stringify(data);
    init.headers = { ...init.headers, "Content-Type": "application/json" };
  }
  const res = await fetch(path, init);
  const text = await res.text();
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!res.ok) {
    throw new ApiError(res.status, String(body.error ?? "error"), String(body.message ?? `HTTP ${res.status}`), body);
  }
  return body as T;
}

export const api = {
  me: () => call<Me>("GET", "/api/me"),
  brief: () => call<Brief>("GET", "/api/brief"),
  tasks: (q: string, status: string) =>
    call<{ tasks: TaskView[] }>("GET", `/api/tasks?${new URLSearchParams({ q, status })}`),
  task: (id: string) => call<TaskDetail>("GET", `/api/tasks/${id}`),
  addTask: (data: { title: string; planned_date?: string | null; notes?: string; op_id: string }) =>
    call<{ task: TaskView }>("POST", "/api/tasks", data),
  editTask: (id: string, patch: TaskPatch) => call<{ task: TaskView }>("PATCH", `/api/tasks/${id}`, patch),
  setStatus: (id: string, action: "complete" | "drop" | "reopen", revision: number) =>
    call<{ task: TaskView }>("POST", `/api/tasks/${id}/${action}`, { revision }),
  settings: () =>
    call<{ settings: Settings; version: number; updated_at: string; defaults: Settings }>("GET", "/api/settings"),
  saveSettings: (settings: Settings, version: number) =>
    call<{ settings: Settings; version: number }>("PUT", "/api/settings", { settings, version }),
  discovered: () =>
    call<{ options: Record<string, { value: string; label: string; found_at: string }[]> }>("GET", "/api/options"),
  googleOptions: (kind: string, q = "") =>
    call<{ options: Option[] }>("GET", `/api/google/options?${new URLSearchParams({ kind, q })}`),
  disconnectGoogle: () => call<{ ok: true }>("POST", "/api/google/disconnect", {}),
  saveRunner: (repo: string, token: string) => call<{ runner: Runner }>("PUT", "/api/runner", { repo, token }),
  removeRunner: () => call<{ ok: true }>("DELETE", "/api/runner"),
  rotateKey: (kind: "job" | "bot") => call<{ key: string }>("POST", `/api/keys/${kind}`, {}),
  databaseToken: () => call<{ url: string; token: string }>("POST", "/api/keys/database", {}),
  runs: () => call<{ runs: RunView[] }>("GET", "/api/runs"),
  run: (id: string) => call<{ run: RunView }>("GET", `/api/runs/${id}`),
  refresh: (debug = false, backfill_days = 0) =>
    call<{ run: RunView; created: boolean }>("POST", "/api/runs", { debug, backfill_days }),
  dismissNote: (id: string) => call<{ ok: true }>("POST", `/api/notes/${id}/dismiss`, {}),
  logout: () => call<Record<string, never>>("POST", "/auth/logout", {}),
};

export const ACTIVE_RUN = ["queued", "dispatched", "running"];
