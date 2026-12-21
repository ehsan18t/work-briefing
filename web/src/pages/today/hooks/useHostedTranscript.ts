import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { HostedRunnerStatus, HostedRunView } from "../../../../../shared/ai_hosted_run_api";
import type { ConsentReceipt, Preview } from "../../../../../shared/ai_preview";
import { ApiError, api } from "../../../api";
import { runnerReady } from "../../../features/ai/hosted/guards";

// This pointer is only for an exact read-only lookup. It never leaves tab memory
// except in that owner's authenticated lookup, and is not used to authorize a POST.
const unacknowledgedStarts = new Map<string, string>();
// A route remounted during the POST may still hold its original uncertainty pointer.
const predecessorRejections = new Map<string, string>();
function isPreStartPredecessor(error: unknown) {
  return error instanceof ApiError && error.status === 409 && error.body.error === "hosted_predecessor_held";
}
async function discoverCurrent(owner: string) {
  // A handoff may remove Workspace pending after it queues in Control. Read
  // Workspace first so the handoff cannot appear absent at both endpoints.
  const pendingStart = await api.hostedPendingStart(owner);
  const run = await api.hostedCurrent(owner);
  return { run, pendingStart };
}
export const SAVED_TRANSCRIPT_BINDING = "__saved_transcript_binding__";
const terminal = (run: HostedRunView | null) => run?.state === "complete" || run?.state === "cancelled";

// Status recovery needs an owner; starting also needs a pinned verified release,
// authoritative preview/consent and the server's one-shot CAS.
export function useHostedTranscript(
  owner: string,
  status: HostedRunnerStatus | undefined,
  enrolled: boolean,
  busy: boolean,
) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<Awaited<ReturnType<typeof api.hostedCatalog>> | null>(null);
  const [source, setSource] = useState("");
  const [preset, setPreset] = useState("");
  const boundPreset = options?.presets.find((item) => item.id === options.bound_preset_id) ?? null;
  const selectedPreset =
    preset === SAVED_TRANSCRIPT_BINDING ? boundPreset : (options?.presets.find((item) => item.id === preset) ?? null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [consent, setConsent] = useState<ConsentReceipt | null>(null);
  const query = useQueryClient();
  const lookupKey = ["hosted-current-run", owner];
  const [observedRun, setObservedRun] = useState<HostedRunView | null>(null);
  const [dismissedRun, setDismissedRun] = useState<string | null>(null);
  const [uncertainConsent, setUncertainConsent] = useState(() => unacknowledgedStarts.get(owner) ?? null);
  const [exactPending, setExactPending] = useState<string | null>(null);
  const [predecessorRecovery, setPredecessorRecovery] = useState<"awaiting" | "manual" | null>(() =>
    predecessorRejections.has(owner) ? "awaiting" : null,
  );
  const predecessorBlocked = predecessorRecovery === "awaiting";
  const [pendingConfirmed, setPendingConfirmed] = useState<string | null>(null);
  const [pendingCancelUnknown, setPendingCancelUnknown] = useState<string | null>(null);
  const current = useQuery({
    queryKey: lookupKey,
    enabled: enrolled && !uncertainConsent && !predecessorRecovery,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: () => discoverCurrent(owner),
  });
  const currentRun = current.isSuccess ? current.data.run : null;
  const recovered = currentRun && currentRun.id !== dismissedRun ? currentRun : null;
  const pendingStart = predecessorBlocked
    ? null
    : uncertainConsent
      ? exactPending
      : (current.data?.pendingStart ?? null);
  const run =
    observedRun ?? (predecessorBlocked || uncertainConsent || (pendingStart && terminal(recovered)) ? null : recovered);
  const uncertain = uncertainConsent !== null;
  const canPreview =
    runnerReady(status) &&
    current.isSuccess &&
    !current.isFetching &&
    !predecessorBlocked &&
    !run &&
    !pendingStart &&
    !uncertain;
  function publishRun(next: HostedRunView, clearPending = false) {
    setObservedRun(next);
    query.setQueryData<Awaited<ReturnType<typeof discoverCurrent>>>(lookupKey, (previous) => ({
      run: next,
      pendingStart: clearPending ? null : (previous?.pendingStart ?? null),
    }));
  }
  function clearAttempt() {
    unacknowledgedStarts.delete(owner);
    setUncertainConsent(null);
    setExactPending(null);
    setPendingConfirmed(null);
  }
  const [notice, setNotice] = useState("");
  const [working, setWorking] = useState(false);
  const pending = useRef(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelUnknown, setCancelUnknown] = useState(false);
  const pinnedRelease = useRef("");
  const epoch = useRef(0);
  const latestBusy = useRef(busy);
  latestBusy.current = busy;
  const [now, setNow] = useState(() => Date.now());
  const expires = consent?.expires_ms ?? preview?.expires_ms ?? null;
  useEffect(() => {
    if (!expires) return;
    const id = setTimeout(() => setNow(Date.now()), Math.max(0, expires - Date.now()) + 1);
    return () => clearTimeout(id);
  }, [expires]);
  useEffect(
    () => () => {
      epoch.current++;
    },
    [],
  );
  const expired = expires !== null && expires <= Math.max(now, Date.now());
  function clear() {
    setConfirmCancel(false);
    setPendingConfirmed(null);
    setPreview(null);
    setConsent(null);
    setNotice("");
    setNow(Date.now());
  }
  const statusKey = (s: HostedRunnerStatus) => JSON.stringify([s.repository, s.release_tag, s.release_sha]);
  async function action(fn: (alive: () => boolean) => Promise<void>, fail: string, manageExisting = false) {
    if (pending.current || (!manageExisting && (latestBusy.current || !canPreview))) return;
    pending.current = true;
    setWorking(true);
    setNotice("");
    const stamp = epoch.current;
    const alive = () => epoch.current === stamp;
    try {
      if (!manageExisting) {
        if (!status || !runnerReady(status)) throw new Error("Runner unavailable.");
        const current = await api.hostedStatus(owner);
        if (!alive()) return;
        if (!runnerReady(current) || statusKey(current) !== pinnedRelease.current || latestBusy.current)
          throw new Error("Runner changed.");
      }
      await fn(alive);
    } catch {
      if (alive()) {
        setNotice(fail);
        setPreview(null);
        setConsent(null);
      }
    } finally {
      if (alive()) {
        pending.current = false;
        setWorking(false);
      }
    }
  }
  const loadOptions = () => {
    if (!canPreview || !status || pending.current || busy) return;
    pinnedRelease.current = statusKey(status);
    setSource("");
    setPreset("");
    clear();
    setOptions(null);
    void action(async (alive) => {
      const next = await api.hostedCatalog(owner);
      if (alive()) setOptions(next);
    }, "Transcript sources are unavailable. No run was started.");
  };
  const show = () => {
    if (
      pending.current ||
      (!enrolled && !run && !uncertain && !pendingStart && !predecessorBlocked) ||
      (canPreview && busy)
    )
      return;
    setOpen(true);
    if (predecessorBlocked)
      setNotice("The previous transcript run needs attention. No new transcript run was started.");
    if (canPreview) loadOptions();
  };
  const close = () => {
    if (!pending.current) {
      setOpen(false);
      clear();
    }
  };
  function change(field: "source" | "preset", value: string) {
    if (pending.current || run || uncertain) return;
    if (field === "source") setSource(value);
    else setPreset(value);
    clear();
  }
  function inspect() {
    if (!options?.sources.some((s) => s.id === source) || !selectedPreset || preview || run) return;
    void action(async (alive) => {
      const p = await api.hostedPreview(owner, source, preset === SAVED_TRANSCRIPT_BINDING ? "" : selectedPreset.id);
      if (!alive()) return;
      if (p.preset_id !== selectedPreset.id || p.preset_name !== selectedPreset.name) {
        clear();
        setOptions(null);
        setSource("");
        setPreset("");
        setNotice("The selected preset changed. Reload the choices and choose again. No run was started.");
        return;
      }
      setPreview(p);
    }, "Could not verify this preview. No run was started.");
  }
  function confirm() {
    if (preview?.capability !== "ready_to_confirm" || expired || consent || run) return;
    void action(async (alive) => {
      const c = await api.hostedConsent(owner, preview);
      if (alive()) setConsent(c);
    }, "Could not confirm permission. Review a new preview before starting.");
  }
  function markPredecessor() {
    setPredecessorRecovery("awaiting");
    clearAttempt();
    setConsent(null);
    setPreview(null);
    setOptions(null);
    setSource("");
    setPreset("");
    setNotice("The previous transcript run needs attention. No new transcript run was started.");
  }
  async function checkPredecessor(alive: () => boolean) {
    const id = predecessorRejections.get(owner);
    if (!id) return;
    if (uncertainConsent) markPredecessor();
    try {
      const result = await current.refetch({ throwOnError: true });
      if (!alive()) return;
      if (predecessorRejections.get(owner) === id) predecessorRejections.delete(owner);
      // Do not re-enable the background Current query here: this endpoint may reconcile a signed hold.
      setPredecessorRecovery("manual");
      setNotice(
        result.data?.run || result.data?.pendingStart
          ? "No new transcript run was started. Review the previous request’s status."
          : "No new transcript run was started. No previous transcript request is currently visible.",
      );
    } catch {
      if (alive()) setNotice("No new transcript run was started. The previous run’s status could not be verified.");
    }
  }
  function start() {
    if (!consent || expired || run || uncertain) return;
    void action(async (alive) => {
      // A lost receipt is not evidence of a failed dispatch. Never silently send again.
      const id = consent.consent_id;
      predecessorRejections.delete(owner);
      unacknowledgedStarts.set(owner, id);
      setUncertainConsent(id);
      let result: HostedRunView;
      try {
        result = await api.hostedStart(owner, consent);
      } catch (error) {
        // Only the worker's audited pre-reservation conflict proves this consent did not queue.
        if (!isPreStartPredecessor(error)) throw error;
        if (unacknowledgedStarts.get(owner) === id) {
          unacknowledgedStarts.delete(owner);
          predecessorRejections.set(owner, id);
        }
        if (alive()) markPredecessor();
        return;
      }
      if (alive()) {
        clearAttempt();
        publishRun(result, true);
        setConsent(null);
        setPreview(null);
      }
    }, "Could not verify that the run started. Check its status; no second start was sent.");
  }
  function refresh() {
    if (pending.current) return;
    setPendingConfirmed(null);
    if (predecessorBlocked || (uncertainConsent && predecessorRejections.get(owner) === uncertainConsent)) {
      void action(checkPredecessor, "Could not verify the previous run.", true);
      return;
    }
    if (uncertainConsent) {
      void action(
        async (alive) => {
          const pendingId = await api.hostedPendingStart(owner, uncertainConsent);
          if (!alive()) return;
          const next = await api.hostedByConsent(owner, uncertainConsent);
          if (!alive()) return;
          if (!next) {
            setExactPending(pendingId);
            setPendingCancelUnknown(null);
            if (!pendingId) setNotice("No run is confirmed for this request yet. No second start was sent.");
            return;
          }
          clearAttempt();
          publishRun(next, true);
          setPendingCancelUnknown(null);
        },
        "Could not verify this request. No second start was sent.",
        true,
      );
      return;
    }
    if (!run) {
      if (enrolled)
        void action(
          async (alive) => {
            const result = await current.refetch({ throwOnError: true });
            if (alive() && result.isSuccess) setPendingCancelUnknown(null);
          },
          "Could not verify the latest transcript status.",
          true,
        );
      return;
    }
    void action(
      async (alive) => {
        const next = await api.hostedRun(owner, run.id);
        if (alive()) {
          publishRun(next);
          setConfirmCancel(false);
          setCancelUnknown(false);
        }
      },
      "Could not verify the latest run status.",
      true,
    );
  }
  function cancel() {
    if (!run || pending.current || cancelUnknown || run.state === "complete" || run.state === "cancelled") return;
    if (!confirmCancel) {
      setConfirmCancel(true);
      return;
    }
    void action(
      async (alive) => {
        setConfirmCancel(false);
        setCancelUnknown(true);
        const next = await api.hostedCancel(owner, run.id);
        if (alive()) {
          publishRun(next);
          setCancelUnknown(false);
        }
      },
      "Cancellation not confirmed. Check status before trying again.",
      true,
    );
  }
  function abandonPending() {
    if (!pendingStart || pending.current || pendingCancelUnknown === pendingStart || (!uncertain && !current.isSuccess))
      return;
    if (pendingConfirmed !== pendingStart) {
      setPendingConfirmed(pendingStart);
      return;
    }
    void action(
      async (alive) => {
        setPendingConfirmed(null);
        setPendingCancelUnknown(pendingStart);
        const result = await api.hostedCancelPendingStart(owner, pendingStart);
        if (!alive()) return;
        if (result.cleared) {
          if (uncertainConsent) clearAttempt();
          await current.refetch();
          if (!alive()) return;
          setNotice("Cancelled the unqueued start. No transcript run started for that request.");
        } else {
          if (uncertainConsent) clearAttempt();
          publishRun(result.run, true);
          setNotice("This request had already queued. This action did not cancel the run.");
        }
        setPendingCancelUnknown(null);
      },
      "Cancellation is not confirmed. Check status before making another change.",
      true,
    );
  }
  function resetPreview() {
    if (!pending.current && !run && !uncertain) clear();
  }
  function finish() {
    if (!pending.current && run && terminal(run)) {
      setDismissedRun(run.id);
      setObservedRun(null);
      setOpen(false);
      clear();
    }
  }
  return {
    open,
    options,
    boundPreset,
    selectedPreset,
    canPreview,
    pendingStart,
    pendingConfirmed: pendingStart !== null && pendingConfirmed === pendingStart,
    pendingCancelDisabled: pendingStart === pendingCancelUnknown || (!uncertain && !current.isSuccess),
    abandonPending,
    predecessorBlocked,
    checkingRun: current.isFetching,
    currentUnavailable: current.isError,
    loadOptions,
    source,
    preset,
    preview,
    consent,
    run,
    notice,
    working,
    uncertain,
    expired,
    show,
    close,
    change,
    inspect,
    confirm,
    start,
    refresh,
    cancel,
    confirmCancel,
    cancelUnknown,
    resetPreview,
    finish,
  };
}
