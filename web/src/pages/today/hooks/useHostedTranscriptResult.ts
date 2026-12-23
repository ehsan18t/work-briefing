import { useState } from "react";
import { api } from "../../../api";

// Each row belongs to one immutable receipt; keep duplicate source text and use its receipt position.
function rows<T>(run: string, group: string, list: T[]) {
  return list.map((value, position) => ({ id: `${run}:${group}:${position}`, value }));
}
function project(r: Awaited<ReturnType<typeof api.hostedResult>>) {
  return {
    ...r,
    decisions: rows(r.run_id, "decision", r.decisions),
    my_action_items: rows(r.run_id, "action", r.my_action_items),
    waiting_on_others: rows(r.run_id, "waiting", r.waiting_on_others),
    open_questions: rows(r.run_id, "question", r.open_questions),
  };
}

export function useHostedTranscriptResult(owner: string, run: string | null) {
  const [result, setResult] = useState<ReturnType<typeof project> | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "unavailable">("idle");
  async function load() {
    if (state === "loading") return;
    setResult(null);
    setState("loading");
    try {
      setResult(project(await api.hostedResult(owner, run)));
      setState("idle");
    } catch {
      setState("unavailable");
    }
  }
  return { result, state, load };
}
