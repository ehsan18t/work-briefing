// Calls to the Worker. State changes carry X-Requested-With, which the Worker requires (CSRF).
import type {
  AiBinding,
  AiBindingChange,
  AiConnectionDraft,
  AiContext,
  AiPresetDraft,
  AiWriteReceipt,
} from "../../shared/ai";
import type {
  HostedPendingStartCancelResult,
  HostedPendingStartLookupResult,
  HostedRunLookupResult,
  HostedRunnerStatus,
  HostedRunView,
  HostedStartReceipt,
  HostedTranscriptCatalog,
} from "../../shared/ai_hosted_run_api";
import type { ConsentReceipt, Preview } from "../../shared/ai_preview";
import type { AiSettingsResponse } from "../../shared/ai_settings_api";
import { type HostedTranscriptResult, isHostedTranscriptResult } from "../../shared/ai_transcript_result.ts";
import type {
  Brief,
  ContextBundle,
  Me,
  MeetingContextBundle,
  MeetingMemory,
  MoneyAccountView,
  MoneyAffordabilityResult,
  MoneyBillView,
  MoneyForecastMonth,
  MoneyIouView,
  MoneyPersonSummary,
  MoneyPlannedExpenseView,
  MoneySavingsGoalView,
  MoneySummary,
  MoneyTransactionView,
  Option,
  PersonalNoteView,
  Priority,
  ReminderView,
  RepeatRule,
  Runner,
  RunView,
  Settings,
  TaskDetail,
  TaskPatch,
  TaskScope,
  TaskView,
  TelegramConnection,
} from "../../shared/types";
import { assertCatalog, assertPreview, assertRun, assertStatus, hostedId } from "./features/ai/hosted/guards.ts";
import { isTranscriptSourceId } from "./features/ai/hosted/transcriptSource.ts";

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

/** The account this tab loaded. Every request names it, so a sign-in in another tab cannot mix accounts. */
let account = "";

export function bindAccount(email: string): void {
  account = email;
}

const SIGNED_OUT_KEY = "wb-signed-out";

let endSession: (() => void) | undefined;

function reloadAccount() {
  endSession?.();
  window.location.reload();
}

export function watchAccount(onEnd: () => void) {
  endSession = onEnd;
  const onStorage = (event: StorageEvent) => {
    if (event.key === SIGNED_OUT_KEY) reloadAccount();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener("storage", onStorage);
    endSession = undefined;
  };
}

function checkSession(status: number, error: unknown) {
  if (status === 401 && error === "signed_out") endSession?.();
  if (status === 409 && error === "account_changed") reloadAccount();
}

async function call<T>(method: string, path: string, data?: unknown, redirect?: RequestRedirect): Promise<T> {
  const headers: Record<string, string> = { "X-Requested-With": "briefing" };
  if (account) headers["X-Briefing-Account"] = account;
  const init: RequestInit = { method, headers, credentials: "same-origin" };
  if (redirect) init.redirect = redirect;
  if (data !== undefined) {
    init.body = JSON.stringify(data);
    init.headers = { ...init.headers, "Content-Type": "application/json" };
  }
  const res = await fetch(path, init);
  // An unmatched API route on an older dev Worker/proxy may return an HTML or text 404.
  // A request to read AI settings cannot indicate an expired session via a 404.
  if (method === "GET" && path === "/api/ai/settings" && res.status === 404)
    throw new ApiError(404, "not_found", "AI settings endpoint not found.", {});
  const text = await res.text();
  if (res.ok) return JSON.parse(text || "{}");

  const body: Record<string, unknown> = text ? JSON.parse(text) : {};
  if (path.startsWith("/api/")) checkSession(res.status, body.error);
  throw new ApiError(res.status, String(body.error ?? "error"), String(body.message ?? `HTTP ${res.status}`), body);
}

// The Worker uses UTC seconds with an explicit +00:00 offset. Round-trip to reject
// permissive Date.parse inputs, including impossible dates it silently rolls over.
function validRunReceiptTime(value: unknown) {
  if (typeof value !== "string" || value.length !== 25 || !value.endsWith("+00:00")) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().replace(/\.000Z$/, "+00:00") === value;
}

// Hosted actions are explicit, account-bound, and never redirected or retried by the client.
function sameOwner(owner: string) {
  if (!account || owner !== account) throw new Error("Account changed.");
}
export const api = {
  hostedStatus: async (owner: string) => {
    sameOwner(owner);
    return assertStatus(await call<HostedRunnerStatus>("GET", "/api/ai/runner/status", undefined, "error"));
  },
  hostedCatalog: async (owner: string) => {
    sameOwner(owner);
    return assertCatalog(await call<HostedTranscriptCatalog>("GET", "/api/ai/transcripts", undefined, "error"));
  },
  hostedVerifyTranscript: async (owner: string, sourceId: string) => {
    sameOwner(owner);
    if (!isTranscriptSourceId(sourceId)) throw new Error("Invalid transcript source ID.");
    const receipt = await call<{ status: "verified" | "not_verifiable" }>(
      "POST",
      "/api/ai/transcripts/verify",
      { source_id: sourceId },
      "error",
    );
    if (
      !receipt ||
      Object.keys(receipt).length !== 1 ||
      (receipt.status !== "verified" && receipt.status !== "not_verifiable")
    )
      throw new Error("Unknown transcript verification receipt.");
    return receipt.status;
  },
  hostedPreview: async (owner: string, source: string, preset: string) => {
    sameOwner(owner);
    return assertPreview(
      await call<Preview>(
        "POST",
        "/api/ai/preview",
        { stage: "transcript_extraction", source_id: source, ...(preset ? { preset_override_id: preset } : {}) },
        "error",
      ),
      source,
      preset,
    );
  },
  hostedConsent: async (owner: string, p: Preview) => {
    sameOwner(owner);
    assertPreview(p, p.source_id, p.preset_id ?? "");
    if (p.capability !== "ready_to_confirm" || !p.preview_id || !p.expires_ms || p.expires_ms <= Date.now())
      throw new Error("Preview expired.");
    const receipt = await call<ConsentReceipt>(
      "POST",
      "/api/ai/consents",
      {
        preview_id: p.preview_id,
        confirm: true,
        paid: false,
        approved_connection_ids: p.candidates.filter((c) => c.status === "eligible").map((c) => c.connection_id),
        approved_data_classes: p.required_data_classes,
      },
      "error",
    );
    if (
      !hostedId(receipt?.consent_id) ||
      !Number.isSafeInteger(receipt.expires_ms) ||
      receipt.expires_ms <= Date.now() ||
      receipt.expires_ms > p.expires_ms
    )
      throw new Error("Unknown consent receipt.");
    return receipt;
  },
  hostedStart: async (owner: string, receipt: ConsentReceipt) => {
    sameOwner(owner);
    if (!hostedId(receipt.consent_id) || !Number.isSafeInteger(receipt.expires_ms) || receipt.expires_ms <= Date.now())
      throw new Error("Consent expired.");
    const result = await call<HostedStartReceipt>(
      "POST",
      "/api/runs/with-ai",
      { consent_id: receipt.consent_id },
      "error",
    );
    if (typeof result?.created !== "boolean") throw new Error("Unknown run receipt.");
    return assertRun(result.run);
  },
  hostedCancel: async (owner: string, id: string) => {
    sameOwner(owner);
    if (!hostedId(id)) throw new Error("Invalid run.");
    const result = await call<{ run: HostedRunView }>("POST", `/api/runs/with-ai/${id}/cancel`, {}, "error");
    return assertRun(result.run, id);
  },
  hostedRun: async (owner: string, id: string) => {
    sameOwner(owner);
    if (!hostedId(id)) throw new Error("Invalid run.");
    const result = await call<{ run: HostedRunView }>("GET", `/api/runs/with-ai/${id}`, undefined, "error");
    return assertRun(result.run, id);
  },
  hostedResult: async (owner: string, id: string | null) => {
    sameOwner(owner);
    if (id !== null && !hostedId(id)) throw new Error("Invalid run.");
    const result = await call<HostedTranscriptResult>(
      "GET",
      `/api/runs/with-ai/${id ?? "latest-completed"}/result`,
      undefined,
      "error",
    );
    sameOwner(owner);
    if (!isHostedTranscriptResult(result) || (id !== null && result.run_id !== id))
      throw new Error("Unknown transcript result.");
    return result;
  },
  hostedCurrent: async (owner: string) => {
    sameOwner(owner);
    const result = await call<HostedRunLookupResult>("GET", "/api/runs/with-ai/current", undefined, "error");
    return result?.run === null ? null : assertRun(result?.run);
  },
  hostedByConsent: async (owner: string, consentId: string) => {
    sameOwner(owner);
    if (!hostedId(consentId)) throw new Error("Invalid consent.");
    const result = await call<HostedRunLookupResult>(
      "GET",
      `/api/runs/with-ai/by-consent/${consentId}`,
      undefined,
      "error",
    );
    return result?.run === null ? null : assertRun(result?.run);
  },
  hostedPendingStart: async (owner: string, consentId?: string) => {
    sameOwner(owner);
    if (consentId !== undefined && !hostedId(consentId)) throw new Error("Invalid consent.");
    const path = "/api/runs/with-ai/pending-start";
    const result = await call<HostedPendingStartLookupResult>(
      "GET",
      consentId === undefined ? path : `${path}/by-consent/${consentId}`,
      undefined,
      "error",
    );
    if (result?.pending_start_id === null || hostedId(result?.pending_start_id)) return result.pending_start_id;
    throw new Error("Unknown unqueued start.");
  },
  hostedCancelPendingStart: async (owner: string, id: string): Promise<HostedPendingStartCancelResult> => {
    sameOwner(owner);
    if (!hostedId(id)) throw new Error("Invalid unqueued start.");
    const result = await call<HostedPendingStartCancelResult>(
      "POST",
      `/api/runs/with-ai/pending-start/${id}/cancel`,
      undefined,
      "error",
    );
    if (result?.cleared === true && result.run === null) return { cleared: true, run: null };
    if (result?.cleared === false && result.run) return { cleared: false, run: assertRun(result.run) };
    throw new Error("Cancellation outcome unknown.");
  },
  aiSettings: () => call<AiSettingsResponse>("GET", "/api/ai/settings"),
  createAiConnection: (draft: AiConnectionDraft) => call<AiWriteReceipt>("POST", "/api/ai/connections", { draft }),
  editAiConnection: (id: string, expected_revision: number, draft: AiConnectionDraft) =>
    call<AiWriteReceipt>("PATCH", `/api/ai/connections/${encodeURIComponent(id)}`, { expected_revision, draft }),
  setAiConnectionEnabled: (id: string, expected_revision: number, enabled: boolean) =>
    call<AiWriteReceipt>("POST", `/api/ai/connections/${encodeURIComponent(id)}/enabled`, {
      expected_revision,
      enabled,
    }),
  createAiPreset: (draft: AiPresetDraft) => call<AiWriteReceipt>("POST", "/api/ai/presets", { draft }),
  editAiPreset: (id: string, expected_revision: number, draft: AiPresetDraft) =>
    call<AiWriteReceipt>("PATCH", `/api/ai/presets/${encodeURIComponent(id)}`, { expected_revision, draft }),
  deleteAiSetting: (
    kind: "connections" | "presets",
    id: string,
    expected_revision: number,
    settings_revision: number,
  ) =>
    call<AiWriteReceipt>("DELETE", `/api/ai/${kind}/${encodeURIComponent(id)}`, {
      expected_revision,
      settings_revision,
    }),
  setAiBindings: (context: AiContext, changes: AiBindingChange[]) =>
    call<{ bindings: AiBinding[] }>("PUT", `/api/ai/bindings/${context}`, { changes }),
  me: () => call<Me>("GET", "/api/me"),
  brief: () => call<Brief>("GET", "/api/brief"),
  tasks: (q: string, status: string, limit = 200, opts?: { scope?: string; priority?: string; cursor?: string }) => {
    const params = new URLSearchParams({ q, status, limit: String(limit) });
    if (opts?.scope && opts.scope !== "ALL") params.set("scope", opts.scope);
    if (opts?.priority && opts.priority !== "ALL") params.set("priority", opts.priority);
    if (opts?.cursor) params.set("cursor", opts.cursor);
    return call<{ tasks: TaskView[]; next_cursor: string | null }>("GET", `/api/tasks?${params}`);
  },
  task: (id: string) => call<TaskDetail>("GET", `/api/tasks/${id}`),
  addTask: (data: {
    title: string;
    planned_date?: string | null;
    due_date?: string | null;
    priority?: Priority;
    scope?: TaskScope;
    repeat_rule?: RepeatRule;
    project?: string;
    notes?: string;
    checklist_items?: string[];
    op_id: string;
  }) => call<{ task: TaskView }>("POST", "/api/tasks", data),
  editTask: (id: string, patch: TaskPatch) => call<{ task: TaskView }>("PATCH", `/api/tasks/${id}`, patch),
  setStatus: (id: string, action: "complete" | "drop" | "reopen", revision: number) =>
    call<{ task: TaskView }>("POST", `/api/tasks/${id}/${action}`, { revision }),
  settings: () =>
    call<{ settings: Settings; version: number; updated_at: string; defaults: Settings; invalid: string | null }>(
      "GET",
      "/api/settings",
    ),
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
  disableBot: () => call<{ ok: true }>("DELETE", "/api/keys/bot"),
  databaseToken: (revokeOthers = false) =>
    call<{ url: string; token: string; expires: string }>("POST", "/api/keys/database", {
      revoke_others: revokeOthers,
    }),
  runs: () => call<{ runs: RunView[] }>("GET", "/api/runs"),
  run: (id: string) => call<{ run: RunView }>("GET", `/api/runs/${id}`),
  cancelRun: (id: string) => call<{ run: RunView }>("POST", `/api/runs/${id}/cancel`),
  refresh: (debug = false, backfill_days = 0) =>
    call<{ run: RunView; created: boolean }>("POST", "/api/runs", { debug, backfill_days }),
  // An older Worker must fail closed: no redirect, alternate endpoint, or legacy retry.
  syncOnly: async () => {
    const receipt = await call<{ run: RunView; created: boolean }>("POST", "/api/runs/sync-only", {}, "error");
    if (
      receipt?.run?.ai_mode !== "sources_only" ||
      typeof receipt.run.id !== "string" ||
      !receipt.run.id ||
      ![...ACTIVE_RUN, ...TERMINAL_RUN].includes(receipt.run.state) ||
      !validRunReceiptTime(receipt.run.created_at) ||
      typeof receipt.created !== "boolean"
    )
      throw new Error("Sync only could not be confirmed.");
    return receipt;
  },
  dismissNote: (id: string) => call<{ ok: true }>("POST", `/api/notes/${id}/dismiss`, {}),
  reopenNote: (id: string) => call<{ ok: true }>("POST", `/api/notes/${id}/reopen`, {}),
  personalNotes: (q = "") =>
    call<{ notes: PersonalNoteView[] }>("GET", `/api/personal-notes?${new URLSearchParams({ q })}`),
  addPersonalNote: (data: { title: string; body?: string; items?: string[]; pinned?: boolean }) =>
    call<{ note: PersonalNoteView }>("POST", "/api/personal-notes", data),
  editPersonalNote: (
    id: string,
    patch: {
      revision?: number;
      title?: string;
      body?: string;
      append_body?: string;
      add_items?: string[];
      toggle_items?: { item: number | string; checked?: boolean }[];
      pinned?: boolean;
    },
  ) => call<{ note: PersonalNoteView }>("PATCH", `/api/personal-notes/${id}`, patch),
  deletePersonalNote: (id: string) => call<{ ok: true }>("DELETE", `/api/personal-notes/${id}`),
  meetingContext: (event: string) =>
    call<MeetingContextBundle>("GET", `/api/meeting-context?${new URLSearchParams({ event })}`),
  context: (q: string) => call<ContextBundle>("GET", `/api/context?${new URLSearchParams({ q })}`),
  meetings: (q = "") => call<{ meetings: MeetingMemory[] }>("GET", `/api/meetings?${new URLSearchParams({ q })}`),
  reminders: () => call<{ reminders: ReminderView[] }>("GET", "/api/reminders"),
  addReminder: (data: {
    title: string;
    remind_at: string;
    notes?: string;
    task_id?: string;
    repeat_rule?: RepeatRule;
  }) => call<{ reminder: ReminderView }>("POST", "/api/reminders", data),
  snoozeReminder: (id: string, data: { minutes?: number; remind_at?: string }) =>
    call<{ reminder: ReminderView }>("POST", `/api/reminders/${id}/snooze`, data),
  completeReminder: (id: string) => call<{ reminder: ReminderView }>("POST", `/api/reminders/${id}/complete`, {}),
  deleteReminder: (id: string) => call<{ ok: true }>("DELETE", `/api/reminders/${id}`),
  telegram: () => call<{ telegram: TelegramConnection }>("GET", "/api/telegram"),
  createTelegramLinkToken: () =>
    call<{ token: string; command: string; deep_link: string; expires_at: string }>(
      "POST",
      "/api/telegram/link-token",
      {},
    ),
  disconnectTelegram: () => call<{ ok: true }>("DELETE", "/api/telegram"),
  testTelegram: () => call<{ ok: true }>("POST", "/api/telegram/test", {}),
  moneySummary: (month?: string) =>
    call<MoneySummary>("GET", `/api/money/summary${month ? `?month=${encodeURIComponent(month)}` : ""}`),
  moneyForecast: (months = 3) =>
    call<{ forecast: MoneyForecastMonth[] }>("GET", `/api/money/forecast?months=${months}`),
  moneyAffordability: (data: { amount: number; title?: string; month?: string }) =>
    call<MoneyAffordabilityResult>("POST", "/api/money/affordability", data),
  moneySaveAccount: (data: Record<string, unknown>, id?: string) =>
    id
      ? call<{ account: MoneyAccountView }>("PATCH", `/api/money/accounts/${id}`, data)
      : call<{ account: MoneyAccountView }>("POST", "/api/money/accounts", data),
  moneyArchiveAccount: (id: string) => call<{ account: MoneyAccountView }>("DELETE", `/api/money/accounts/${id}`),
  moneyReconcileAccount: (id: string, data: Record<string, unknown>) =>
    call<{ account: MoneyAccountView; delta_minor: number; adjustment: MoneyTransactionView | null }>(
      "POST",
      `/api/money/accounts/${id}/reconcile`,
      data,
    ),
  moneyTransactions: (params: Record<string, string | boolean | number | undefined>) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== "" && v !== false) qs.set(k, String(v));
    }
    return call<{ transactions: MoneyTransactionView[]; total_minor: number; count: number }>(
      "GET",
      `/api/money/transactions?${qs}`,
    );
  },
  moneyLogTransaction: (data: Record<string, unknown>) =>
    call<{ transaction: MoneyTransactionView; pulse?: string; duplicate_warning?: string }>(
      "POST",
      "/api/money/transactions",
      data,
    ),
  moneyEditTransaction: (id: string, data: Record<string, unknown>) =>
    call<{ transaction: MoneyTransactionView }>("PATCH", `/api/money/transactions/${id}`, data),
  moneyAssignAccounts: (assignments: { id: string; account: string }[]) =>
    call<{ updated: MoneyTransactionView[]; errors: { id: string; error: string }[] }>(
      "POST",
      "/api/money/transactions/assign-accounts",
      { assignments },
    ),
  moneyDeleteTransaction: (id: string) =>
    call<{ deleted: MoneyTransactionView; reversed: string[] }>("DELETE", `/api/money/transactions/${id}`),
  moneySaveBill: (data: Record<string, unknown>, id?: string) =>
    id
      ? call<{ bill: MoneyBillView }>("PATCH", `/api/money/bills/${id}`, data)
      : call<{ bill: MoneyBillView }>("POST", "/api/money/bills", data),
  moneyDeleteBill: (id: string) => call<{ ok: true }>("DELETE", `/api/money/bills/${id}`),
  moneyPayBill: (id: string, data: Record<string, unknown> = {}) =>
    call<{
      bill: MoneyBillView;
      transaction_id: string | null;
      price_jump_pct: number | null;
      already_handled?: boolean;
    }>("POST", `/api/money/bills/${id}/pay`, data),
  moneySnoozeBill: (id: string, days = 2) =>
    call<{ bill: MoneyBillView }>("POST", `/api/money/bills/${id}/snooze`, { days }),
  moneySavePlanned: (data: Record<string, unknown>, id?: string) =>
    id
      ? call<{ planned: MoneyPlannedExpenseView; emi_created?: MoneyPlannedExpenseView[] }>(
          "PATCH",
          `/api/money/planned/${id}`,
          data,
        )
      : call<{ planned: MoneyPlannedExpenseView; emi_created?: MoneyPlannedExpenseView[] }>(
          "POST",
          "/api/money/planned",
          data,
        ),
  moneyPlanned: (includeClosed = false) =>
    call<{ planned: MoneyPlannedExpenseView[] }>("GET", `/api/money/planned${includeClosed ? "?all=true" : ""}`),
  moneyExportCsv: async (params: Record<string, string | boolean | undefined> = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== "" && v !== false) qs.set(k, String(v));
    }
    const headers: Record<string, string> = { "X-Requested-With": "briefing" };
    if (account) headers["X-Briefing-Account"] = account;
    const res = await fetch(`/api/money/export.csv${qs.toString() ? `?${qs}` : ""}`, {
      credentials: "same-origin",
      headers,
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 409) {
        const body = await res.json().catch(() => null);
        checkSession(res.status, body?.error);
      }
      throw new Error(`Export failed (HTTP ${res.status})`);
    }
    return res.text();
  },
  moneyPayPlanned: (id: string, data: Record<string, unknown> = {}) =>
    call<{ planned: MoneyPlannedExpenseView; transaction_id: string | null; variance_minor: number; message?: string }>(
      "POST",
      `/api/money/planned/${id}/pay`,
      data,
    ),
  moneyCancelPlanned: (id: string) => call<{ planned: MoneyPlannedExpenseView }>("DELETE", `/api/money/planned/${id}`),
  moneyRolloverPlanned: (data: { ids?: string[]; to_month?: string | undefined } = {}) =>
    call<{ moved: MoneyPlannedExpenseView[]; to_month: string }>("POST", "/api/money/planned/rollover", data),
  moneyIous: (includeSettled = false) =>
    call<{ ious: MoneyIouView[]; people: MoneyPersonSummary[] }>(
      "GET",
      `/api/money/ious${includeSettled ? "?all=true" : ""}`,
    ),
  moneyRecordIou: (data: Record<string, unknown>) =>
    call<{ iou: MoneyIouView; transaction_id: string | null }>("POST", "/api/money/ious", data),
  moneySettleIou: (id: string, data: Record<string, unknown> = {}) =>
    call<{ iou: MoneyIouView; transaction_id: string | null }>("POST", `/api/money/ious/${id}/settle`, data),
  moneyForgiveIou: (id: string) =>
    call<{ iou: MoneyIouView; transaction_id: string | null }>("POST", `/api/money/ious/${id}/forgive`, {}),
  moneySaveGoal: (data: Record<string, unknown>, id?: string) =>
    id
      ? call<{ goal: MoneySavingsGoalView }>("PATCH", `/api/money/goals/${id}`, data)
      : call<{ goal: MoneySavingsGoalView }>("POST", "/api/money/goals", data),
  moneyContributeGoal: (id: string, data: Record<string, unknown>) =>
    call<{ goal: MoneySavingsGoalView; contribution_id: string }>("POST", `/api/money/goals/${id}/contribute`, data),
  moneySetMonthlyTarget: (data: { target: number; month?: string | undefined; notes?: string }) =>
    call<{ month: string; target_minor: number }>("PUT", "/api/money/monthly-target", data),
  moneySetBudget: (data: { category: string; limit: number; month?: string }) =>
    call<{ id: string; category: string; month: string; limit_minor: number }>("PUT", "/api/money/budgets", data),
  logout: async () => {
    await call<Record<string, never>>("POST", "/auth/logout", {});
    localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()));
  },
};

export const ACTIVE_RUN = ["queued", "dispatched", "running"];
export const TERMINAL_RUN = ["succeeded", "partial", "failed", "needs_update", "cancelled"];
