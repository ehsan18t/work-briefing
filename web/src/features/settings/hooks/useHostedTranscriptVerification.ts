import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { HostedRunnerStatus } from "../../../../../shared/ai_hosted_run_api";
import { api } from "../../../api";
import { hostedRunnerKey } from "../../ai/hosted/hooks/useHostedRunner";
import { normalizeTranscriptSource } from "../../ai/hosted/transcriptSource";

export function useHostedTranscriptVerification(owner: string, enabled: boolean) {
  const query = useQueryClient();
  const [input, setInput] = useState("");
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.hostedVerifyTranscript>> | null>(null);
  const [working, setWorking] = useState(false);
  const pending = useRef(false);
  const id = normalizeTranscriptSource(input);
  function change(next: string) {
    if (pending.current) return;
    setResult(null);
    setInput(next);
  }
  async function verify() {
    // Refuse an event from a render that just became stale as a status recheck started.
    const current = query.getQueryState<HostedRunnerStatus>(hostedRunnerKey(owner));
    if (
      !enabled ||
      !id ||
      pending.current ||
      current?.status !== "success" ||
      current.fetchStatus !== "idle" ||
      current.isInvalidated ||
      current.data?.enrolled !== true ||
      current.data.transcript_verification !== true
    )
      return;
    pending.current = true;
    setWorking(true);
    setResult(null);
    try {
      const receipt = await api.hostedVerifyTranscript(owner, id);
      setResult(receipt);
      if (receipt === "verified") setInput("");
    } catch {
      // Do not echo an upstream response, access reason, source or token.
      setResult("not_verifiable");
    } finally {
      pending.current = false;
      setWorking(false);
    }
  }
  return { input, change, verify, result, working, invalid: input.length > 0 && !id, canVerify: enabled && !!id };
}
