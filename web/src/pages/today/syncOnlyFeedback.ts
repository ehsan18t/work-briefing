import type { RunView } from "../../../../shared/types";
import { ACTIVE_RUN, ApiError, TERMINAL_RUN } from "../../api.ts";

export function latestWithSyncReceipt(latest: RunView | null, received: RunView | undefined) {
  // A terminal POST receipt beats pre-POST history or a stale active row for that run.
  // Never use an active receipt to lock the buttons when history polling is unavailable.
  // Compare instants, not wire strings: equivalent UTC timestamps can have different suffixes.
  if (
    received &&
    TERMINAL_RUN.includes(received.state) &&
    (!latest ||
      (latest.id === received.id
        ? ACTIVE_RUN.includes(latest.state)
        : Date.parse(received.created_at) > Date.parse(latest.created_at)))
  )
    return received;
  return latest;
}

export function syncOnlyFeedback(
  error: unknown,
  receipt: { run: RunView; created: boolean } | undefined,
  latest: RunView | null,
) {
  if (error instanceof ApiError) {
    if (error.status === 404)
      return { alert: true, text: "Sync only is unavailable on this version of the app. Update the app to use it." };
    if (error.code === "workspace_update")
      return { alert: true, text: "Update this workspace before starting Sync only." };
    if (error.code === "active_run_conflict")
      return {
        alert: true,
        text: "Sync only did not start because a different refresh was active. Check the latest refresh before trying again.",
      };
  }
  if (error) return { alert: true, text: "Could not confirm Sync only. Check the latest refresh before trying again." };
  const received = receipt?.run;
  const history = latestWithSyncReceipt(latest, received);
  const run =
    !received ||
    (history && (history.id === received.id || Date.parse(history.created_at) >= Date.parse(received.created_at)))
      ? history
      : received;
  if (run?.ai_mode !== "sources_only") return null;
  if (run.state === "needs_update")
    return { alert: true, text: "Sync only needs a runner update. Update your runner before trying again." };
  if (run.state === "cancelled") return { alert: true, text: "Sync only was cancelled." };
  if (run.state === "failed" || run.state === "partial")
    return { alert: true, text: "Sync only did not finish successfully. Check the refresh log for details." };
  if (run.state === "succeeded") return { alert: false, text: "Sync only finished." };
  if (receipt && run.id === received?.id)
    return { alert: false, text: receipt.created ? "Sync only request accepted." : "Sync only was already active." };
  return null;
}
